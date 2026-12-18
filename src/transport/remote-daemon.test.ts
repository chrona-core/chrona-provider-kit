import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { createDirectoryBrowser } from "./directories";
import { createRemoteClient, createRemoteDaemon, digestOf, eventFrame, openTranscriptStore, providerManifest, type AgentDriver, type RemoteOutcome } from "../index";

const token = "synthetic-daemon-secret-ff6839";
const run = { operationId: "run-a", contextKey: "a".repeat(64), deadline: null, sessionId: null, prompt: "hello", systemPrompt: "", tools: [] };
const transport = (send: (...args: Parameters<typeof fetch>) => Promise<Response>): typeof fetch =>
  Object.assign(send, { preconnect: fetch.preconnect });

test("[PKIT-004] authenticated start attaches to a durable claim and reconnect replays only missing events", async () => {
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
      emit({ kind: "live_partial", text: "checking", thinking: true });
      emit({ kind: "transcript_item", item: { kind: "user", at: "now", inputDigest: "a".repeat(64) } });
      emit({ kind: "transcript_item", item: { kind: "text", at: "now", text: "hello" } });
      return { done: done.promise, async inject() {}, async abort() {}, async toolResult() {} };
    },
  };
  let daemon = createRemoteDaemon({ driver, token, journal });
  const request = (path: string, body?: unknown, authorized = true) => daemon.fetch(new Request(`http://daemon/v1/${path}`, {
    method: body ? "POST" : "GET", headers: authorized ? { Authorization: `Bearer ${token}` } : {}, body: body ? JSON.stringify(body) : undefined,
  }));
  const events = async (after: number, extended = false) => (await (await request(`operations/run-a/events?afterSeq=${after}${extended ? "&transcript=2" : ""}`)).text()).split("\n")
    .filter(line => line.startsWith("data: ")).map(line => eventFrame.parse(JSON.parse(line.slice(6))));
  const start = (input = run) => request("operations/start", { run: input, digest: digestOf(input) });
  try {
    expect((await request("health", undefined, false)).status).toBe(401);
    expect((await Promise.all([start(), start()])).map(result => result.status)).toEqual([200, 200]);
    expect((await start({ ...run, prompt: "different" })).status).toBe(409);
    expect(launches).toBe(1);
    const first = await events(0);
    expect(first.map(frame => frame.seq)).toEqual([1, 2, 3, 4]);
    expect(first.slice(1, 3).map(frame => frame.event)).toEqual(Array(2).fill({ kind: "live_partial", text: "" }));
    expect((await events(1, true)).slice(0, 2).map(frame => frame.event)).toMatchObject([
      { kind: "live_partial", text: "checking", thinking: true }, { kind: "transcript_item", item: { kind: "user" } },
    ]);
    expect(JSON.stringify(first)).not.toContain(token);
    expect(JSON.stringify(first)).toContain("[redacted]");
    expect(await events(1)).toEqual(first.slice(1));
    expect(await (await request("operations/run-a/status")).json()).toEqual({ operationId: "run-a", outcome: null, failure: false });
    expect((await request("operations/run-a/release", {})).status).toBe(409);
    expect(await events(0)).toEqual(first);
    expect((await request("operations/run-a/abort", {})).status).toBe(200);
    expect(await events(4)).toEqual([]);
    done.resolve({ outcome: "failed", sessionId: null, error: token });
    const settled = [eventFrame.parse({ seq: 5, event: { kind: "settled", outcome: { outcome: "failed", sessionId: null, error: "[redacted]" } } })];
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(await events(4)).toEqual(settled);
    daemon.close();
    daemon = createRemoteDaemon({ driver, token, journal });
    expect(await events(4)).toEqual(settled);
    expect(await (await request("operations/run-a/status")).json()).toEqual({ operationId: "run-a", outcome: { outcome: "failed", sessionId: null, error: "[redacted]" }, failure: false });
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

test("[PKIT-004] [PKIT-005] a claim reopened without exit evidence remains unknown", async () => {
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

test("[PKIT-005] cancels a claimed launch and frees active capacity only after terminal evidence", async () => {
  const directory = await mkdtemp(join(tmpdir(), "chrona-kit-cancel-"));
  const entered = Promise.withResolvers<void>(), allowLaunch = Promise.withResolvers<void>(), prevented = Promise.withResolvers<void>();
  const confirmed = Promise.withResolvers<RemoteOutcome>();
  const launches: string[] = [], stops: string[] = [];
  const driver: AgentDriver = {
    async health() { throw new Error("Unexpected health call"); }, async listModels() { return []; },
    async startSession(input, _emit, beforeLaunch) {
      if (input.operationId === "prepare") {
        entered.resolve();
        await allowLaunch.promise;
        try { beforeLaunch(); }
        catch (error) { prevented.resolve(); throw error; }
      } else beforeLaunch();
      launches.push(input.operationId);
      return { done: input.operationId === "active" ? confirmed.promise : new Promise<RemoteOutcome>(() => {}),
        async inject() {}, async abort() { stops.push(input.operationId); }, async toolResult() {} };
    },
  };
  const daemon = createRemoteDaemon({ driver, token, journal: join(directory, "operations.db") });
  const client = createRemoteClient("http://daemon", token, transport((url, options) => daemon.fetch(new Request(url, options))));
  const input = (operationId: string) => ({ ...run, operationId });
  try {
    await client.start(input("prepare"));
    await entered.promise;
    expect(await client.abort("prepare")).toEqual({ requested: true });
    expect((await client.status("prepare")).outcome).toEqual({ outcome: "failed", sessionId: null, error: "Remote launch cancelled before dispatch" });
    allowLaunch.resolve();
    await prevented.promise;
    expect(await client.abort("prepare")).toEqual({ requested: true });
    expect(await client.start(input("prepare"))).toEqual({ operationId: "prepare" });
    expect(launches).toEqual([]);
    for (let index = 0; index < 63; index++) await client.start(input(`held-${index}`));
    await client.start(input("active"));
    expect(await client.abort("active")).toEqual({ requested: true });
    expect(stops).toEqual(["active"]);
    expect(await client.status("active")).toEqual({ operationId: "active", outcome: null, failure: false });
    await expect(client.start(input("replacement"))).rejects.toMatchObject({ code: "capacity" });
    const terminal = { outcome: "failed", sessionId: null, error: "Driver confirmed stop" } as const;
    confirmed.resolve(terminal);
    await new Promise<void>(resolve => setImmediate(resolve));
    expect((await client.status("active")).outcome).toEqual(terminal);
    expect(await client.abort("active")).toEqual({ requested: true });
    expect(stops).toEqual(["active"]);
    expect(await client.start(input("replacement"))).toEqual({ operationId: "replacement" });
    expect(launches).toHaveLength(65);
  } finally {
    allowLaunch.resolve();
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

test("[PKIT-003] client and daemon preserve structured results, early event wake-up, and request failures", async () => {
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
      return { done: done.promise, async inject(message) { expect(message).toBe("continue"); }, async abort() {}, async toolResult() {} };
    },
  };
  const daemon = createRemoteDaemon({ driver, token, journal });
  const endpoint = "http://daemon";
  const request = transport((input, init) => daemon.fetch(new Request(input, init)));
  const client = createRemoteClient(endpoint, token, request);
  const denied = createRemoteClient(endpoint, "wrong-fixture-token", request);
  try {
    await expect(denied.health()).rejects.toMatchObject({ code: "invalid", message: "Remote daemon rejected its credential" });
    expect(await client.health()).toMatchObject({ name: "fake", available: true, workspaceRoot: "/remote" });
    expect(await client.start(run)).toEqual({ operationId: run.operationId });
    await new Promise<void>(resolve => setImmediate(resolve));
    await expect(client.start({ ...run, prompt: "different" })).rejects.toMatchObject({ code: "conflict" });
    await expect(client.start({ ...run, operationId: "custom-cwd", cwd: "/remote" })).rejects.toMatchObject({ code: "forbidden" });
    await expect(client.status("missing")).rejects.toMatchObject({ code: "not_found" });
    await expect(client.inject(run.operationId, "")).rejects.toMatchObject({ code: "invalid" });
    expect(await client.inject(run.operationId, "continue")).toEqual({ accepted: true });
    expect(await client.status(run.operationId)).toEqual({ operationId: run.operationId, outcome: null, failure: false });
    const startedAt = Date.now();
    const waiting = client.events(run.operationId, 0, { waitMs: 5000 });
    setTimeout(() => emitEvent({ kind: "transcript_item", item: { kind: "text", at: "now", text: "woke" } }), 40);
    const frames = await waiting;
    expect(Date.now() - startedAt).toBeLessThan(1500);
    expect(frames).toEqual([{ seq: 1, event: { kind: "transcript_item", item: { kind: "text", at: "now", text: "woke" } } }]);
    expect(await client.abort(run.operationId)).toEqual({ requested: true });
    const outcome = { outcome: "finished", sessionId: null, error: null } as const;
    done.resolve(outcome);
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(await client.events(run.operationId, 1)).toEqual([{ seq: 2, event: { kind: "settled", outcome } }]);
    expect(await client.status(run.operationId)).toEqual({ operationId: run.operationId, outcome, failure: false });
    expect(await client.release(run.operationId)).toEqual({ released: true });

    const discontinuous = createRemoteClient(endpoint, token, transport(async () => new Response(
      `data: ${JSON.stringify({ seq: 4, event: { kind: "settled", outcome } })}\n\n`,
      { headers: { "content-type": "text/event-stream" } },
    )));
    await expect(discontinuous.events(run.operationId, 2)).rejects.toMatchObject({ code: "unknown", message: "Remote event sequence is discontinuous" });
    const failed = createRemoteClient(endpoint, token, transport(async () => { throw new TypeError("loopback unavailable"); }));
    await expect(failed.events(run.operationId, 2)).rejects.toThrow("loopback unavailable");

    const pending = Promise.withResolvers<RemoteOutcome>();
    const full = createRemoteDaemon({ driver: { ...driver, async startSession(_run, _emit, beforeLaunch) {
      beforeLaunch();
      return { done: pending.promise, async inject() {}, async abort() {}, async toolResult() {} };
    } }, token, journal: join(directory, "full.db") });
    try {
      const capacity = createRemoteClient(endpoint, token, transport((input, init) => full.fetch(new Request(input, init))));
      for (let index = 0; index < 64; index++) await capacity.start({ ...run, operationId: `pending-${index}` });
      await expect(capacity.start({ ...run, operationId: "overflow" })).rejects.toMatchObject({ code: "capacity" });
    } finally { full.close(); pending.resolve(outcome); }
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
  expect(manifest).toMatchObject({ manifestVersion: 1, provides: { provider: "1.0.0" }, requires: { "kernel.agent": "^1.0.0" } });
  expect(manifest.tools[0]).toMatchObject({ contract: "provider", readOnly: true, visibility: ["kernel"], parameters: { properties: { providerId: { type: "string" } } } });
});

test("[KERNEL-192] restricted HTTP launch fences version, daemon and parent cwd before dispatch", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "chrona-restricted-http-"));
  const directories = await createDirectoryBrowser(cwd, [cwd]);
  const executions: { id: string; cwd?: string; piVersion?: string }[] = [];
  let version: string | null = "1.8.0";
  const driver: AgentDriver = {
    async health() { throw new Error("Unexpected health call"); }, async listModels() { return []; },
    async restrictedConversationVersion() { return version; },
    async startSession(input, _emit, beforeLaunch, restriction) {
      beforeLaunch();
      executions.push({ id: input.operationId, cwd: input.cwd ?? cwd, piVersion: restriction?.piVersion });
      const done = Promise.withResolvers<RemoteOutcome>();
      return { cwd: input.cwd ?? cwd, done: done.promise, async inject() {}, async toolResult() {},
        async abort() { done.resolve({ outcome: "failed", sessionId: null, error: "Stopped by fixture" }); } };
    },
  };
  const daemon = createRemoteDaemon({ driver, token, directories, journal: join(cwd, "operations.db") });
  const send = (url: string | URL | Request, options?: RequestInit) => daemon.fetch(new Request(url, options));
  const client = createRemoteClient("http://daemon", token, transport(send));
  const post = (path: string, body: unknown) => send(`http://daemon/v1/operations/${path}`, { method: "POST",
    headers: { Authorization: `Bearer ${token}` }, body: JSON.stringify(body) });
  try {
    await client.start(run);
    expect((await send("http://daemon/v1/operations/run-a/restricted-conversation")).status).toBe(401);
    const restriction = { ...await client.restrictedConversation(run.operationId), parentOperationId: run.operationId };
    const child = { ...run, operationId: "child", contextKey: "b".repeat(64), deadline: new Date(Date.now() + 60_000).toISOString() };
    const raw = (input: unknown, restrictionInput: unknown = restriction) => {
      const payload = { run: input, restriction: restrictionInput };
      return post("start-restricted", { ...payload, digest: digestOf(payload) });
    };
    for (const input of [{ ...child, deadline: null }, { ...child, sessionId: "prior-session" },
      { ...child, providerOptions: { chronaRestrictedDelegation: false } }, { ...child, resources: "configured" },
      { ...child, tools: [{ name: "bash", description: "Forbidden tool", parameters: {} }] }]) {
      expect((await raw(input)).status).toBe(400);
    }
    const invalidLegacy = { ...child, providerOptions: { chronaRestrictedDelegation: true } };
    expect((await post("start", { run: invalidLegacy, digest: digestOf(invalidLegacy) })).status).toBe(400);
    expect((await raw(child, { ...restriction, version: 2 })).status).toBe(400);
    expect((await raw(child, { ...restriction, binding: crypto.randomUUID() })).status).toBe(403);
    expect((await raw(child, { ...restriction, piVersion: "1.8.1" })).status).toBe(403);
    expect((await raw(child, { ...restriction, parentOperationId: "different" })).status).toBe(403);
    expect((await raw({ ...child, cwd: tmpdir() })).status).toBe(403);
    version = null;
    await expect(client.restrictedConversation(run.operationId)).rejects.toMatchObject({ code: "forbidden" });
    expect((await raw(child)).status).toBe(403);
    expect(executions.map(item => item.id)).toEqual([run.operationId]);
    version = "1.8.0";
    await expect(client.abort(child.operationId, true)).rejects.toMatchObject({ code: "not_found" });
    expect((await Promise.all([raw(child), raw(child)])).map(reply => reply.status)).toEqual([200, 200]);
    expect(executions).toEqual([{ id: run.operationId, cwd, piVersion: undefined }, { id: child.operationId, cwd, piVersion: version }]);
    await client.abort(child.operationId, true);
    expect((await client.status(child.operationId)).outcome).toMatchObject({ outcome: "failed" });
    await client.abort(run.operationId);
    expect((await raw(child)).status).toBe(200);
    expect((await raw({ ...child, operationId: "new-child" })).status).toBe(403);
    expect(executions).toHaveLength(2);
    const project = await mkdtemp(join(cwd, "project-"));
    const projectTarget = { ...await client.restrictedConversation(), projectRoot: project };
    const projectChild = { ...child, operationId: "project-child", cwd: project };
    expect((await raw({ ...projectChild, cwd }, projectTarget)).status).toBe(403);
    await client.startRestricted(projectChild, projectTarget);
    expect(executions.at(-1)).toEqual({ id: "project-child", cwd: project, piVersion: version });
    await client.abort(projectChild.operationId, true);
  } finally { daemon.close(); await rm(cwd, { recursive: true, force: true }); }
});
