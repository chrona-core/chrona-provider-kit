import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import type { RemoteEvent } from "../driver";
import { eventFrame, remoteStatus } from "../transport/remote-protocol";

export class ProviderError extends Error {
  constructor(readonly code: "conflict" | "not_found" | "unknown" | "capacity" | "invalid" | "forbidden", message: string) { super(message); }
}

export class PreviewAccessError extends ProviderError {
  constructor(readonly reason: 'directory_restricted' | 'permission_denied', message: string) { super('forbidden', message); }
}

export function digestOf(value: unknown) {
  const json = JSON.stringify(value, (_key, item: unknown) => item && typeof item === "object" && !Array.isArray(item)
    ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) : item);
  return createHash("sha256").update(json).digest("hex");
}

export function createOperations(path: string, capacity = 64) {
  const db = new Database(path, { create: true, strict: true });
  db.exec(    "PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA busy_timeout = 3000;" +
    "CREATE TABLE IF NOT EXISTS operations (id TEXT PRIMARY KEY, digest TEXT NOT NULL, outcome TEXT, launched INTEGER NOT NULL DEFAULT 0);" +
    "CREATE TABLE IF NOT EXISTS events (id TEXT NOT NULL, seq INTEGER NOT NULL, event TEXT NOT NULL, PRIMARY KEY(id, seq));");
  const columns = db.query<{ name: string }, []>("PRAGMA table_info(operations)").all();
  // Claims from earlier builds may already have reached a guardian.
  if (!columns.some(column => column.name === "launched")) db.exec("ALTER TABLE operations ADD COLUMN launched INTEGER NOT NULL DEFAULT 1");
  if (!columns.some(column => column.name === "launch_id")) db.exec("ALTER TABLE operations ADD COLUMN launch_id TEXT");
  const rowFor = db.query<{ digest: string; outcome: string | null; launched: number; launch_id: string | null }, [string]>("SELECT digest, outcome, launched, launch_id FROM operations WHERE id = ?");
  const insert = db.query("INSERT INTO operations (id, digest, launched) VALUES (?, ?, 0)");
  const mark = db.query("UPDATE operations SET launched = 1, launch_id = ? WHERE id = ? AND outcome IS NULL");
  const confirmIdleStop = db.query("UPDATE operations SET outcome = json_remove(outcome, '$.stopEvidence') WHERE id = ? AND json_extract(outcome, '$.stopEvidence') = 'provider_idle'");
  const clear = db.query("DELETE FROM events WHERE id = ?");
  const unsettled = db.query<{ count: number }, []>("SELECT count(*) AS count FROM operations WHERE outcome IS NULL");
  const nextSeq = db.query<{ seq: number }, [string]>("SELECT coalesce(max(seq), 0) + 1 AS seq FROM events WHERE id = ?");
  const append = db.query("INSERT INTO events (id, seq, event) VALUES (?, ?, ?)");
  const settle = db.query("UPDATE operations SET outcome = ? WHERE id = ?");
  const list = db.query<{ seq: number; event: string }, [string, number]>("SELECT seq, event FROM events WHERE id = ? AND seq > ? ORDER BY seq LIMIT 32");
  const owned = (id: string) => {
    const row = rowFor.get(id);
    if (!row) throw new ProviderError("not_found", "Operation not found");
    return row;
  };
  function claimed(id: string, digest: string) {
    const existing = rowFor.get(id);
    if (existing && existing.digest !== digest) throw new ProviderError("conflict", "Operation digest changed");
    return !!existing;
  }
  const claim = db.transaction((id: string, digest: string) => {
    if (claimed(id, digest)) return false;
    if (unsettled.get()!.count >= capacity) throw new ProviderError("capacity", "Operation capacity reached");
    insert.run(id, digest);
    return true;
  });
  const record = db.transaction((id: string, event: RemoteEvent) => {
    if (owned(id).outcome) throw new ProviderError("conflict", "Operation already settled");
    const seq = nextSeq.get(id)!.seq;
    const frame = eventFrame.parse({ seq, event });
    if (event.kind === "settled") settle.run(JSON.stringify(event.outcome), id);
    append.run(id, seq, JSON.stringify(frame.event));
    return frame;
  });
  const cancelPending = db.transaction((id: string, onlyClaimed = false) => {
    const row = rowFor.get(id);
    if (row?.launched || row?.outcome || onlyClaimed && !row) return false;
    if (!row) insert.run(id, "cancelled-before-start");
    record(id, { kind: "settled", outcome: { outcome: "failed", sessionId: null, error: "Remote launch cancelled before dispatch" } });
    return true;
  });
  return {
    claimed, claim: claim.immediate, record: record.immediate, cancelPending: cancelPending.immediate,
    markLaunched(id: string, launchId?: string) {
      if (!mark.run(launchId ?? null, id).changes) throw new ProviderError("conflict", "Operation has been cancelled");
    },
    launchId(id: string) { return owned(id).launch_id ?? id; },
    confirmIdleStop(id: string) { confirmIdleStop.run(id); },
    release(id: string) {
      if (!owned(id).outcome) throw new ProviderError("conflict", "Operation has not settled");
      clear.run(id);
    },
    status(id: string) {
      const { outcome } = owned(id);
      return remoteStatus.parse({ operationId: id, outcome: outcome === null ? null : JSON.parse(outcome), failure: false });
    },
    events(id: string, after: number) {
      owned(id);
      return list.all(id, after).map(row => eventFrame.parse({ seq: row.seq, event: JSON.parse(row.event) }));
    },
    close() { db.close(); },
  };
}
