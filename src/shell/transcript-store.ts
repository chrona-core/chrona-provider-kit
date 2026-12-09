import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { operationId, sequence, transcriptItem } from "../transport/remote-protocol";
import { ProviderError } from "./operations";
import { redactTranscript } from "./redaction";

const limitSchema = z.number().int().min(1).max(300);
const tailBytes = 192 * 1024;
type Item = z.infer<typeof transcriptItem>;
type Row = { position: number; item: string; bytes: number };

export function openTranscriptStore(directory: string, secrets: readonly string[] = [], filename = "remote-transcript.sqlite") {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const db = new Database(join(directory, filename), { create: true, strict: true });
  db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA busy_timeout = 3000;" +
    "CREATE TABLE IF NOT EXISTS items (position INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE, item TEXT NOT NULL, bytes INTEGER NOT NULL);");
  const insert = db.query("INSERT INTO items (id, item, bytes) VALUES (?, ?, ?) ON CONFLICT(id) DO NOTHING");
  const pageRows = db.query<Row, [number, number]>("SELECT position, item, bytes FROM items WHERE position > ? ORDER BY position ASC LIMIT ?");
  const tailRows = db.query<Row, [number]>("SELECT position, item, bytes FROM items ORDER BY position DESC LIMIT ?");
  const decode = (row: Row) => transcriptItem.parse(JSON.parse(row.item));
  return {
    append(id: string, seq: number, item: Item) {
      const key = `${operationId.parse(id)}:${sequence.positive().parse(seq)}`;
      const checked = transcriptItem.parse({ ...redactTranscript(item, secrets), id: key });
      if (checked.kind === "text" && checked.partial) throw new ProviderError("invalid", "Partial text belongs to the live view");
      const json = JSON.stringify(checked);
      insert.run(key, json, Buffer.byteLength(json));
    },
    page(limit: number, cursor?: string) {
      const size = Math.min(limitSchema.parse(limit), 100);
      const after = cursor === undefined ? 0 : sequence.positive().parse(Number(cursor));
      const rows = pageRows.all(after, size + 1);
      const items: Item[] = [], gaps: { reason: string }[] = [];
      let consumed = 0, bytes = 0, lastPosition = after;
      for (const row of rows.slice(0, size)) {
        if (row.bytes > tailBytes) { gaps.push({ reason: "item_too_large" }); consumed++; lastPosition = row.position; continue; }
        if (bytes + row.bytes > tailBytes) break;
        items.push(decode(row)); bytes += row.bytes; consumed++; lastPosition = row.position;
      }
      return { items, nextCursor: rows.length > consumed ? String(lastPosition) : null, gaps };
    },
    tail(limit: number) {
      const rows = tailRows.all(limitSchema.parse(limit));
      const items: Item[] = [];
      let bytes = 0;
      for (const row of rows) {
        if (row.bytes > tailBytes) continue;
        if (bytes + row.bytes > tailBytes) break;
        items.push(decode(row)); bytes += row.bytes;
      }
      return items.reverse();
    },
    close() { db.close(); },
  };
}
