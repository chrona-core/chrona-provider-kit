import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import type { localProcessLauncher } from "../../transport/local";

type Process = ReturnType<ReturnType<typeof localProcessLauncher>["launch"]>;
type Frame = { id?: number | string; method?: string; params?: unknown; result?: unknown; error?: { code?: number } };

export function codexRpc(process: Process, notify: (method: string, params: unknown) => void) {
  const { stdin, stdout, stderr, closed } = process;
  if (!stdin || !stdout) throw new Error("Codex app-server requires stdin and stdout");
  // Codex diagnostics can include configuration or request data.
  stderr?.resume();
  const lines = createInterface({ input: stdout });
  const pending = new Map<number, { resolve: (result: unknown) => void; reject: (error: Error) => void }>();
  const failure = Promise.withResolvers<never>();
  void failure.promise.catch(() => undefined); // Also observed by the session, after initialization.
  let ended: Error | undefined;
  let nextId = 0;

  function fail(error: Error) {
    if (ended) return;
    ended = error;
    for (const { reject } of pending.values()) reject(error);
    pending.clear();
    failure.reject(error);
  }
  const send = (frame: object) => stdin.write(`${JSON.stringify(frame)}\n`);
  stdin.on("error", () => fail(new Error("Codex app-server stdin failed")));
  lines.on("error", () => fail(new Error("Codex app-server stdout failed")));
  lines.on("close", () => fail(new Error("Codex app-server closed its output")));
  void closed.then(({ code }) => fail(new Error(`Codex app-server exited (${code ?? "signal"})`)), () => fail(new Error("Codex app-server stop is unconfirmed")));
  lines.on("line", (line: string) => {
    try {
      const frame: Frame = JSON.parse(line);
      if (typeof frame.method === "string") {
        if (frame.id !== undefined) {
          send({ id: frame.id, error: { code: -32601, message: "This Chrona driver does not grant server requests" } });
        } else notify(frame.method, frame.params);
      } else if (typeof frame.id === "number") {
        const request = pending.get(frame.id);
        if (!request) return;
        pending.delete(frame.id);
        if (frame.error) request.reject(new Error(`Codex app-server rejected the request (${Number(frame.error.code)})`));
        else request.resolve(frame.result);
      }
    } catch (error) {
      fail(new Error("Codex app-server event handling failed", { cause: error }));
    }
  });

  async function request(method: string, params: object) {
    if (ended) throw ended;
    const id = ++nextId;
    const response = Promise.withResolvers<unknown>();
    pending.set(id, response);
    const timeout = setTimeout(() => response.reject(new Error(`Codex app-server ${method} timed out`)), 5000);
    try {
      send({ id, method, params });
      return await response.promise;
    } finally {
      clearTimeout(timeout);
      pending.delete(id);
    }
  }
  return {
    request,
    failure: failure.promise,
    async initialize() {
      await request("initialize", { clientInfo: { name: "chrona_remote", title: "Chrona Remote", version: "1" } });
      send({ method: "initialized" });
    },
    async stop() {
      if (!stdin.writableEnded && !stdin.destroyed) stdin.end();
      await Promise.race([closed, delay(750, undefined, { ref: false })]);
      process.kill();
      await closed;
    },
  };
}
