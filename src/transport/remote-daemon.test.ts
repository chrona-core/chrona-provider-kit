import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { createRemoteClient, createRemoteDaemon, digestOf, eventFrame, openTranscriptStore, providerManifest, type AgentDriver, type RemoteOutcome } from "../index";

const token = "synthetic-daemon-secret-ff6839";
const run = { operationId: "run-a", contextKey: "a".repeat(64), deadline: null, sessionId: null, prompt: "hello", systemPrompt: "", tools: [] };

test("authenticated start attaches to a durable claim and reconnect replays only missing events", async () => {
  const directory = await mkdtemp(join(tmpdir(), "chrona-kit-"));
  const journal = join(directory, "operations.db");
  const done = Promise.withResolvers<RemoteOutcome>();
  let launches = 0;
  const driver: AgentDriver = {
    async health() { return { name: "fake", supportsRunModel: true, complete: false, available: true, sandboxed: false,
      error: null, hostname: "fake", platform: "linux", workspaceRoot: "/remote" }; },
    async listModels() { return []; },
    async startSession(_run, emit, beforeLaunch) {
      beforeLaunch();
      launches++;
      emit({ kind: "live_partial", text: `Authorization: Bearer ${token}` });
      emit({ kind: "transcript_item", item: { kind: "text", at: "now", text: "hello" } });
      return { done: done.promise, async inject() {}, async abort() {}, async toolResult() {} };
    },
  };
  let daemon = createRemoteDaemon({ driver, token, journal });
  const request = (path: string, body?: unknown, authorized = true) => daemon.fetch(new Request(`http://daemon/v1/${path}`, {
    method: body ? "POST" : "GET", headers: authorized ? { Authorization: `Bearer ${token}` } : {}, body: body ? JSON.stringify(body) : undefined,
  }));
  const events = async (after: number) => (await (await request(`operations/run-a/events?afterSeq=${after}`)).text()).split("\n")
    .filter(line => line.startsWith("data: ")).map(line => eventFrame.parse(JSON.parse(line.slice(6))));
  const start = (input = run) => request("operations/start", { run: input, digest: digestOf(input) });
  try {
    expect((await request("health", undefined, false)).status).toBe(401);
    expect((await Promise.all([start(), start()])).map(result => result.status)).toEqual([200, 200]);
    expect((await start({ ...run, prompt: "different" })).status).toBe(409);
    expect(launches).toBe(1);
    const first = await events(0);
    expect(first.map(frame => frame.seq)).toEqual([1, 2]);
    expect(JSON.stringify(first)).not.toContain(token);
    expect(JSON.stringify(first)).toContain("[redacted]");
    expect(await events(1)).toEqual(first.slice(1));
    expect(await (await request("operations/run-a/status")).json()).toEqual({ operationId: "run-a", outcome: null, failure: false });
    expect((await request("operations/run-a/abort", {})).status).toBe(200);
    expect(await events(2)).toEqual([]);
    done.resolve({ outcome: "failed", sessionId: null, error: token });
    const settled = [eventFrame.parse({ seq: 3, event: { kind: "settled", outcome: { outcome: "failed", sessionId: null, error: "[redacted]" } } })];
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(await events(2)).toEqual(settled);
    daemon.close();
    daemon = createRemoteDaemon({ driver, token, journal });
    expect(await events(2)).toEqual(settled);
    expect((await start()).status).toBe(200);
    expect(launches).toBe(1);
    expect((await request("operations/run-a/release", {})).status).toBe(200);
    expect(await events(0)).toEqual([]);
    expect((await start()).status).toBe(200);
    const cancelled = { ...run, operationId: "cancelled" };
    expect((await request("operations/cancelled/abort", {})).status).toBe(200);
    expect((await start(cancelled)).status).toBe(409);
    expect(launches).toBe(1);
  } finally {
    daemon.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("a claim reopened without exit evidence remains unknown", async () => {
  const directory = await mkdtemp(join(tmpdir(), "chrona-kit-"));
  const journal = join(directory, "operations.db");
  let launches = 0;
  const driver: AgentDriver = {
    async health() { throw new Error("unavailable"); }, async listModels() { return []; },
    async startSession(_run, _emit, beforeLaunch) { beforeLaunch(); launches++; return new Promise(() => {}); },
  };
  let daemon = createRemoteDaemon({ driver, token, journal });
  const request = (action: string, body?: unknown) => daemon.fetch(new Request(`http://daemon/v1/operations/${action}`, {
    method: body ? "POST" : "GET", headers: { Authorization: `Bearer ${token}` }, body: body ? JSON.stringify(body) : undefined,
  }));
  const input = { run, digest: digestOf(run) };
  try {
    expect((await request("start", input)).status).toBe(200);
    daemon.close();
    const legacy = new Database(journal);
    legacy.exec("ALTER TABLE operations DROP COLUMN launched");
    legacy.close();
    daemon = createRemoteDaemon({ driver, token, journal });
    expect((await request("start", input)).status).toBe(200);
    expect(launches).toBe(1);
    expect((await request("run-a/abort", {})).status).toBe(503);
    expect(await (await request("run-a/status")).json()).toEqual({ operationId: "run-a", outcome: null, failure: false });
  } finally {
    daemon.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("transcript mirror deduplicates and pages complete records forward within its byte window", async () => {
  const directory = await mkdtemp(join(tmpdir(), "chrona-transcript-"));
  const store = openTranscriptStore(directory, [token]);
  try {
    for (const seq of [1, 2]) store.append("run-a", seq, { kind: "text", at: "now", text: token + "x".repeat(120_000) });
    store.append("run-a", 2, { kind: "text", at: "now", text: "duplicate" });
    expect(store.tail(3).map(item => item.id)).toEqual(["run-a:2"]);
    expect(JSON.stringify(store.tail(3))).not.toContain(token);
    const page = store.page(2);
    expect(page.items.map(item => item.id)).toEqual(["run-a:1"]);
    expect(store.page(2, page.nextCursor!).items.map(item => item.id)).toEqual(["run-a:2"]);
  } finally {
    store.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("long-polled events wake immediately when a new frame arrives", async () => {
  const directory = await mkdtemp(join(tmpdir(), "chrona-kit-wait-"));
  const journal = join(directory, "operations.db");
  const done = Promise.withResolvers<RemoteOutcome>();
  let emitEvent!: Parameters<AgentDriver["startSession"]>[1];
  const driver: AgentDriver = {
    async health() { return { name: "fake", supportsRunModel: true, complete: false, available: true, sandboxed: false,
      error: null, hostname: "fake", platform: "linux", workspaceRoot: "/remote" }; },
    async listModels() { return []; },
    async startSession(_run, emit, beforeLaunch) {
      beforeLaunch();
      emitEvent = emit;
      return { done: done.promise, async inject() {}, async abort() {}, async toolResult() {} };
    },
  };
  const daemon = createRemoteDaemon({ driver, token, journal });
  const request = (path: string, body?: unknown) => daemon.fetch(new Request(`http://daemon/v1/${path}`, {
    method: body ? "POST" : "GET", headers: { Authorization: `Bearer ${token}` }, body: body ? JSON.stringify(body) : undefined,
  }));
  try {
    expect((await request("operations/start", { run, digest: digestOf(run) })).status).toBe(200);
    await new Promise<void>(resolve => setImmediate(resolve));
    const startedAt = Date.now();
    const waiting = request("operations/run-a/events?afterSeq=0&waitMs=5000");
    setTimeout(() => emitEvent({ kind: "transcript_item", item: { kind: "text", at: "now", text: "woke" } }), 40);
    const response = await waiting;
    expect(Date.now() - startedAt).toBeLessThan(1500);
    const frames = (await response.text()).split("\n").filter(line => line.startsWith("data: ")).map(line => eventFrame.parse(JSON.parse(line.slice(6))));
    expect(frames).toHaveLength(1);
    expect(frames[0]?.event).toMatchObject({ kind: "transcript_item", item: { text: "woke" } });
    done.resolve({ outcome: "finished", sessionId: null, error: null });
    await new Promise<void>(resolve => setImmediate(resolve));
  } finally {
    daemon.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("a remote hook reply reaches the admitted operation and its event stream resumes after a daemon restart", async () => {
  const directory = await mkdtemp(join(tmpdir(), "chrona-kit-sse-"));
  const journal = join(directory, "operations.db");
  const done = Promise.withResolvers<RemoteOutcome>();
  const replies: unknown[] = [];
  const outcome: RemoteOutcome = { outcome: "finished", sessionId: "saved-session", error: null };
  let launches = 0;
  const driver: AgentDriver = {
    async health() { throw new Error("Unexpected health request"); },
    async listModels() { return []; },
    async startSession(input, emit, beforeLaunch) {
      beforeLaunch();
      launches++;
      expect(input.beforeAgentStart).toBe(true);
      emit({ kind: "before_agent_start", callId: "hook" });
      return { done: done.promise, async inject() {}, async abort() {}, async toolResult(callId, result) {
        replies.push({ callId, result });
        for (let i = 1; i <= 32; i++) emit({ kind: "transcript_item", item: { kind: "text", at: "now", text: `reply ${i}\n界` } });
        done.resolve(outcome);
      } };
    },
  };
  const open = () => {
    const daemon = createRemoteDaemon({ driver, token, journal });
    const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: daemon.fetch });
    const client = createRemoteClient(`http://127.0.0.1:${server.port}`, token);
    return { client, async close() { await server.stop(true); daemon.close(); } };
  };
  const input = { ...run, beforeAgentStart: true as const };
  let node: ReturnType<typeof open> | undefined;
  try {
    node = open();
    const { client } = node;
    expect(await client.start(input)).toEqual({ operationId: run.operationId });
    const hook = { seq: 1, event: { kind: "before_agent_start", callId: "hook" } } as const;
    expect(await client.events(run.operationId, 0)).toEqual([hook]);
    const result = { output: [{ system: "Local hook contribution" }] };
    await expect(client.toolResult("other-operation", { callId: "hook", result })).rejects.toMatchObject({ code: "not_found" });
    expect(replies).toEqual([]);
    expect(await client.toolResult(run.operationId, { callId: "hook", result })).toEqual({ accepted: true });
    expect(replies).toEqual([{ callId: "hook", result }]);
    expect((await client.events(run.operationId, 33, { waitMs: 1000 })).map(frame => frame.event)).toEqual([{ kind: "settled", outcome }]);
    const first = await client.events(run.operationId, 0);
    expect(first).toHaveLength(32);
    expect(first[0]).toEqual(hook);
    await node.close(); node = undefined;
    node = open();
    expect(await node.client.start(input)).toEqual({ operationId: run.operationId });
    expect(launches).toBe(1);
    const rest = await node.client.events(run.operationId, first.at(-1)!.seq);
    expect(rest).toEqual([
      { seq: 33, event: { kind: "transcript_item", item: { kind: "text", at: "now", text: "reply 32\n界" } } },
      { seq: 34, event: { kind: "settled", outcome } },
    ]);
    expect(await node.client.events(run.operationId, 34)).toEqual([]);
    expect(await node.client.status(run.operationId)).toEqual({ operationId: run.operationId, outcome, failure: false });
  } finally {
    await node?.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("provider manifest preserves endpoint routing fields and read-only declarations", () => {
  const manifest = providerManifest({ name: "test-provider", entry: "index.ts", tests: ["test.ts"], uses: ["agent.register"], effects: [] }, {
    health: { input: z.object({ providerId: z.string() }).strict(), output: z.object({ available: z.boolean() }), readOnly: true },
  });
  expect(manifest.tools[0]).toMatchObject({ readOnly: true, visibility: ["kernel"], parameters: { properties: { providerId: { type: "string" } } } });
});
