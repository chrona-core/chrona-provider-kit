import { expect, spyOn, test } from "bun:test";
import { z } from "zod";
import { createModelCache, mountProviderRuntime } from "./module-runtime";
import { ProviderError } from "./operations";
import { requireChatWorktreeCaller } from "../transport/workspace";

test("[PKIT-007] model pages share concurrent lookups, bind cursors to their revision and retry failed queries", async () => {
  const first = { models: ["model-a"], defaultModel: "model-a", nextCursor: "next:1" };
  const last = { models: ["model-b"], defaultModel: "model-a", nextCursor: null };
  const cache = createModelCache<typeof first | typeof last>();
  const pending = Promise.withResolvers<typeof first>();
  const cursors: (string | undefined)[] = [];
  const reported: unknown[] = [];
  const load = async (cursor?: string) => {
    cursors.push(cursor);
    return cursor ? last : pending.promise;
  };
  const reads = [cache.read("r1", undefined, load), cache.read("r1", undefined, load)];
  expect(cursors).toEqual([undefined]);
  pending.resolve(first);
  const initial = { ...first, nextCursor: "r1:next:1" };
  expect(await Promise.all(reads)).toEqual([initial, initial]);
  expect(await cache.read("r1", undefined, load)).toEqual(initial);
  expect(await cache.read("r1", initial.nextCursor, load)).toEqual(last);
  await expect(cache.read("r2", initial.nextCursor, load)).rejects.toMatchObject({ code: "conflict" });
  expect(cursors).toEqual([undefined, "next:1"]);
  const failure = new Error("synthetic catalog failure");
  await expect(cache.read("r2", undefined, async () => { throw failure; }, error => reported.push(error))).rejects.toBe(failure);
  expect(reported).toEqual([failure]);
  expect(await cache.read("r2", undefined, load)).toEqual({ ...first, nextCursor: "r2:next:1" });
  expect(cursors).toEqual([undefined, "next:1", undefined]);
});

test("[PKIT-001] mounted provider resumes work and validates caller and output for each routed tool", async () => {
  const lifecycle: string[] = [];
  const handled: string[] = [];
  let activated!: () => Promise<unknown>;
  let onTool!: (event: { id: string; args: unknown; caller?: { kind: string; module?: string }; call?: { id: string } }) => Promise<unknown>;
  let disconnected!: () => void;
  mountProviderRuntime({
    component: "fixture-provider",
    sdk: {
      chrona: { paths: { module: "", data: "" }, dependencies: {}, async call() { throw new Error("Unexpected SDK call"); } },
      ModelError: ProviderError,
      onActivated(handler) { activated = handler; },
      onTool(handler) { onTool = handler; },
      onDisconnect(handler) { disconnected = handler; },
    },
    endpoints: {
      health: { visibility: "kernel", description: "Read health", input: z.object({}), output: z.object({ available: z.boolean() }) },
      settings: { visibility: "owner", description: "Read settings", input: z.object({}), output: z.object({ version: z.literal(1) }) },
      worktree: { visibility: "modules", input: z.object({}), output: z.object({ path: z.string() }) },
    },
    app: {
      async activate() { lifecycle.push("activate"); },
      resume() { lifecycle.push("resume"); },
      async refresh() { lifecycle.push("refresh"); },
      async stop() { lifecycle.push("stop"); },
      async handle(name, raw, caller) {
        handled.push(name);
        if (name === "worktree") {
          requireChatWorktreeCaller(caller);
          return { path: "/fixture" };
        }
        const { mode } = z.object({ mode: z.enum(["valid", "bad-output", "uncertain"]) }).parse(raw);
        if (mode === "uncertain") throw new ProviderError("unknown", "Unable to confirm outcome");
        if (mode === "bad-output") return {};
        return name === "health" ? { available: true } : { version: 1 };
      },
    },
  });
  const call = { id: "receipt" };
  const args = { mode: "valid" };
  const kernel = { kind: "kernel" };
  const owner = { kind: "owner" };
  try {
    expect(lifecycle).toEqual(["resume"]);
    expect(await activated()).toEqual({});
    expect(lifecycle).toEqual(["resume", "activate"]);
    for (const event of [{ id: "health", caller: owner, call, args }, { id: "settings", caller: kernel, call, args }, { id: "settings", caller: owner, args }]) {
      await expect(onTool(event)).rejects.toMatchObject({ code: "forbidden" });
    }
    await expect(onTool({ id: "missing", caller: kernel, args })).rejects.toMatchObject({ code: "not_found" });
    expect(handled).toEqual([]);
    expect(await onTool({ id: "health", caller: kernel, args })).toEqual({ result: { available: true } });
    for (const caller of [owner, { kind: "module" }]) {
      expect(await onTool({ id: "settings", caller, call, args })).toEqual({ result: { version: 1 } });
    }
    for (const caller of [kernel, owner, { kind: "system", module: "chat" }, { kind: "module", module: "author" }]) {
      await expect(onTool({ id: "worktree", caller, call, args })).rejects.toMatchObject({ code: "forbidden" });
    }
    expect(await onTool({ id: "worktree", caller: { kind: "module", module: "chat" }, call, args })).toEqual({ result: { path: "/fixture" } });
    await expect(onTool({ id: "health", caller: kernel, args: null })).rejects.toMatchObject({ code: "invalid" });
    await expect(onTool({ id: "settings", caller: owner, call, args: { mode: "bad-output" } })).rejects.toMatchObject({ code: "invalid" });
    await expect(onTool({ id: "health", caller: kernel, args: { mode: "uncertain" } })).rejects.toMatchObject({ code: "unknown" });
  } finally {
    const exit = spyOn(process, "exit").mockImplementation(() => undefined as never);
    try {
      disconnected();
      process.off("SIGTERM", disconnected);
      process.off("SIGINT", disconnected);
      await Promise.resolve();
      expect(exit).toHaveBeenCalledWith(0);
    } finally { exit.mockRestore(); }
  }
  expect(lifecycle).toEqual(["resume", "activate", "stop"]);
});
