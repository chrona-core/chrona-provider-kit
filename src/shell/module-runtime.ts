import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { ProviderError } from "./operations";
import type { ProviderTool } from "./manifest";

export type ProviderModelCache = ReturnType<typeof createModelCache>;

export function createModelCache<T extends { nextCursor: string | null }>(ttlMs = 15_000) {
  const entries = new Map<string, { expires: number; pending: Promise<T> }>();
  return {
    async read(revision: string, cursor: string | undefined, load: (rawCursor?: string) => Promise<T>, onError?: (error: unknown) => void): Promise<T> {
      const prefix = `${revision}:`;
      if (cursor && !cursor.startsWith(prefix)) throw new ProviderError("conflict", "Model catalog cursor expired");
      const key = JSON.stringify([prefix, cursor]);
      let entry = entries.get(key);
      if (!entry || entry.expires <= Date.now()) {
        for (const [id, cached] of entries) if (cached.expires <= Date.now()) entries.delete(id);
        const pending = load(cursor?.slice(prefix.length));
        entry = { expires: Date.now() + ttlMs, pending };
        entries.set(key, entry);
        void pending.catch(error => {
          if (entries.get(key)?.pending === pending) entries.delete(key);
          onError?.(error);
        });
      }
      const data = await entry.pending;
      return { ...data, nextCursor: data.nextCursor ? prefix + data.nextCursor : null };
    },
  };
}

type SdkModule = {
  chrona: {
    paths: { module: string; data: string };
    dependencies: Record<string, string | undefined>;
    call(target: any, args?: any): Promise<any>;
  };
  ModelError: new (code: any, message: string) => Error;
  onActivated(handler: () => Promise<Record<string, never>>): void;
  onTool(handler: (event: {
    id: string;
    args: unknown;
    call?: { id?: string };
    caller?: { kind?: string; module?: string };
  }) => Promise<{ result: unknown }>): void;
  onDisconnect(handler: () => void): void;
};

export interface ProviderApplication<TEndpoints extends Record<string, ProviderTool>> {
  activate(): Promise<void>;
  resume(): void;
  refresh(): Promise<void>;
  stop(): Promise<void>;
  handle(name: keyof TEndpoints & string, raw: unknown, caller?: { kind?: string; module?: string }): Promise<unknown>;
}

export function mountProviderRuntime<TEndpoints extends Record<string, ProviderTool>>({
  sdk, component, endpoints, app, page, refreshIntervalMs = 30_000,
}: {
  sdk: SdkModule;
  component: string;
  endpoints: TEndpoints;
  app: ProviderApplication<TEndpoints>;
  page?: { id: string; title: string; bundle: string; tools: readonly (keyof TEndpoints & string)[] };
  refreshIntervalMs?: number;
}) {
  const { chrona, ModelError, onActivated, onTool, onDisconnect } = sdk;
  let pageReady = false, pagePending: Promise<void> | undefined;
  function registerPage() {
    if (!page || pageReady || !chrona.dependencies.web) return;
    return pagePending ??= (async () => {
      const moduleId = chrona.dependencies.web;
      if (!moduleId) throw new Error("Web dependency is unavailable");
      await chrona.call({ moduleId, tool: "page-set" }, {
        id: page.id, title: page.title, layout: "document", purpose: "settings",
        javascript: await readFile(join(chrona.paths.module, page.bundle), "utf8"), tools: [...page.tools],
      });
      pageReady = true;
    })().catch(() => console.error(JSON.stringify({ component, event: "page_registration_failed" })))
      .finally(() => { pagePending = undefined; });
  }
  onActivated(async () => { pageReady = false; await app.activate(); await registerPage(); return {}; });
  app.resume();
  onTool(async event => {
    if (!Object.hasOwn(endpoints, event.id)) throw new ModelError("not_found", `${component} tool not found`);
    const name = event.id as keyof TEndpoints & string;
    const { visibility } = endpoints[name];
    const kind = event.caller?.kind;
    const admitted = visibility === "owner" ? event.call?.id && (kind === "owner" || kind === "module")
      : visibility === "modules" ? event.call?.id && kind === "module" : kind === "kernel";
    if (!admitted) {
      throw new ModelError("forbidden", `${component} request is not admitted`);
    }
    try { return { result: endpoints[name].output.parse(await app.handle(name, event.args, event.caller)) }; }
    catch (error) {
      if (error instanceof ProviderError) throw new ModelError(error.code, error.message);
      if (error instanceof z.ZodError) throw new ModelError("invalid", `Invalid ${component} arguments or response`);
      console.error(JSON.stringify({ component, event: "tool_failed", tool: name }));
      throw new ModelError("unknown", `${component} could not confirm this request`);
    }
  });
  const refresh = setInterval(() => {
    void app.refresh().catch(() => console.error(JSON.stringify({ component, event: "registration_refresh_failed" })));
    void registerPage();
  }, refreshIntervalMs);
  refresh.unref();
  let stopping = false;
  function stop() {
    if (stopping) return;
    stopping = true;
    clearInterval(refresh);
    void app.stop().then(() => process.exit(0), () => process.exit(1));
  }
  onDisconnect(stop);
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
}
