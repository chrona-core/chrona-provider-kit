import { providerModelsV1 } from "../../internal/contracts/src/steward/index";
import { z } from "zod";
import { digestOf, ProviderError } from "../shell/operations";
import { fileReadArgs, fileReadResult } from "./files";
import type { PreviewRequest } from "./preview-bridge";
import { directoryArgs, directoryListing, eventFrame, remoteEnvironment, remoteHealth, remoteStatus, restrictedConversation, restrictedRun, type RemoteDriver, type restrictedLaunch, type remoteRun, type toolResultInput } from "./remote-protocol";

export function createRemoteClient(endpoint: string, token: string, transport = fetch, driver: RemoteDriver = "pi") {
  const base = `${endpoint}${driver === "pi" ? "" : `/${driver}`}/v1`;
  async function request(path: string, payload?: unknown, options?: { timeoutMs?: number; signal?: AbortSignal }) {
    const timeout = AbortSignal.timeout(options?.timeoutMs ?? 5000);
    const signal = options?.signal ? AbortSignal.any([timeout, options.signal]) : timeout;
    const response = await transport(`${base}/${path}`, {
      method: payload === undefined ? "GET" : "POST", redirect: "error", signal,
      headers: { Authorization: `Bearer ${token}`, ...(payload === undefined ? {} : { "Content-Type": "application/json" }),
        ...(path === "operations/start" || path === "operations/start-restricted" ? { "Chrona-Live-Tools": "1" } : {}) },
      body: payload === undefined ? undefined : JSON.stringify(payload),
    });
    if (response.ok) return response;
    await response.body?.cancel();
    if (response.status === 400) throw new ProviderError("invalid", "Remote daemon rejected the request");
    if (response.status === 413) throw new ProviderError("invalid", "Request exceeds the remote daemon body limit");
    if (response.status === 401) throw new ProviderError("invalid", "Remote daemon rejected its credential");
    if (response.status === 403) throw new ProviderError("forbidden", "Remote access denied");
    if (response.status === 429) throw new ProviderError("capacity", "Remote daemon is at capacity");
    if (response.status === 404) throw new ProviderError("not_found", "Remote resource was not found");
    if (response.status === 409) throw new ProviderError("conflict", "Remote resource changed or conflicts with an existing request");
    throw new ProviderError("unknown", `Remote daemon returned HTTP ${response.status}`);
  }
  return {
    async health() { return remoteHealth.parse(await (await request("health")).json()); },
    async environment() { return remoteEnvironment.parse(await (await request("environment")).json()); },
    async directories(args: z.input<typeof directoryArgs> = {}) {
      const { path, includeHidden } = directoryArgs.parse(args);
      const query = new URLSearchParams();
      if (path !== undefined) query.set("path", path);
      if (includeHidden !== undefined) query.set("includeHidden", String(includeHidden));
      return directoryListing.parse(await (await request(`directories?${query}`)).json());
    },
    async preview({ action, path, baseDir, revision, range }: PreviewRequest, signal: AbortSignal) {
      const query = new URLSearchParams({ path, ...(baseDir && { baseDir }), ...(revision && { revision }), ...(action === "list" && { list: "1" }) });
      try {
        return await transport(`${base}/preview${action === "content" ? "/content" : ""}?${query}`, {
          signal, redirect: "error", headers: { Authorization: `Bearer ${token}`, ...(range && { Range: range }) },
        });
      } catch (error) {
        if (signal.aborted) throw error;
        return Response.json({ code: "provider_offline" }, { status: 503 });
      }
    },
    async file(args: z.input<typeof fileReadArgs>) {
      const query = new URLSearchParams();
      for (const [name, value] of Object.entries(fileReadArgs.parse(args))) if (value !== undefined) query.set(name, String(value));
      return fileReadResult.parse(await (await request(`file?${query}`)).json());
    },
    async models(cursor?: string) { return providerModelsV1.parse(await (await request(cursor ? `models?cursor=${encodeURIComponent(cursor)}` : "models")).json()); },
    async start(run: z.infer<typeof remoteRun>) {
      return z.object({ operationId: z.literal(run.operationId) }).strict().parse(await (await request("operations/start", { run, digest: digestOf(run) })).json());
    },
    async restrictedConversation(id?: string) {
      return restrictedConversation.parse(await (await request(id ? `operations/${id}/restricted-conversation` : "restricted-projects")).json());
    },
    async startRestricted(input: z.infer<typeof restrictedRun>, restriction: z.infer<typeof restrictedLaunch>) {
      const run = restrictedRun.parse(input);
      const payload = { run, restriction };
      const reply = await request("operations/start-restricted", { ...payload, digest: digestOf(payload) });
      return z.strictObject({ operationId: z.literal(run.operationId) }).parse(await reply.json());
    },
    async events(id: string, after: number, options?: { waitMs?: number; signal?: AbortSignal }) {
      const waitMs = options?.waitMs ?? 0;
      const query = `afterSeq=${after}&transcript=2${waitMs > 0 ? `&waitMs=${waitMs}` : ""}`;
      const response = await request(`operations/${id}/events?${query}`, undefined, {
        timeoutMs: Math.max(5000, waitMs + 5000), signal: options?.signal,
      });
      if (!response.headers.get("content-type")?.startsWith("text/event-stream")) throw new ProviderError("unknown", "Remote daemon sent an invalid event response");
      return (await response.text()).split("\n").filter(line => line.startsWith("data: ")).map((line, index) => {
        const frame = eventFrame.parse(JSON.parse(line.slice(6)));
        if (frame.seq !== after + index + 1) throw new ProviderError("unknown", "Remote event sequence is discontinuous");
        return frame;
      });
    },
    async status(id: string) { return remoteStatus.parse(await (await request(`operations/${id}/status`)).json()); },
    async abort(id: string, restricted = false) {
      const action = restricted ? "abort-restricted" : "abort";
      return z.object({ requested: z.literal(true) }).parse(await (await request(`operations/${id}/${action}`, {})).json());
    },
    async release(id: string) { return z.object({ released: z.literal(true) }).parse(await (await request(`operations/${id}/release`, {})).json()); },
    async inject(id: string, message: string) { return z.object({ accepted: z.literal(true) }).parse(await (await request(`operations/${id}/inject`, { message })).json()); },
    async toolResult(id: string, result: z.infer<typeof toolResultInput>) {
      return z.object({ accepted: z.literal(true) }).parse(await (await request(`operations/${id}/tool-result`, result)).json());
    },
  };
}
