import { providerModelsV1 } from "../../internal/contracts/src/steward/index";
import { z } from "zod";
import { commandDirectory, providerCommandsV1 } from "../shell/commands";
import { redact } from "../shell/redaction";
import { digestOf, ProviderError } from "../shell/operations";
import { fileReadArgs, fileReadResult } from "./files";
import type { PreviewRequest } from "./preview-bridge";
import { boundWorkspace, workspaceArgs, workspaceResponseBytes, workspaceResult, worktreeArgs, worktreeResult, type WorkspaceArgs, type WorktreeArgs } from "./workspace";
import { directoryArgs, directoryListing, eventFrame, remoteEnvironment, remoteHealth, remoteStatus, restrictedConversation, restrictedRun, type RemoteDriver, type restrictedLaunch, type remoteRun, type toolResultInput } from "./remote-protocol";

async function workspaceJson(response: Response) {
  const reader = response.body?.getReader();
  if (!reader) throw new ProviderError("unknown", "Remote workspace response is empty");
  const buffer = Buffer.alloc(workspaceResponseBytes);
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return JSON.parse(buffer.subarray(0, size).toString());
      if (size + value.byteLength > buffer.length) {
        await reader.cancel();
        throw new ProviderError("capacity", "Remote workspace response exceeds 64 KiB");
      }
      buffer.set(value, size);
      size += value.byteLength;
    }
  } finally { reader.releaseLock(); }
}

export function createRemoteClient(endpoint: string, token: string, transport = fetch, driver: RemoteDriver = "pi") {
  const base = `${endpoint}${driver === "pi" ? "" : `/${driver}`}/v1`;
  async function request(path: string, payload?: unknown, options?: { timeoutMs?: number; signal?: AbortSignal }) {
    const timeout = AbortSignal.timeout(options?.timeoutMs ?? 5000);
    const signal = options?.signal ? AbortSignal.any([timeout, options.signal]) : timeout;
    const response = await transport(`${base}/${path}`, {
      method: payload === undefined ? "GET" : "POST", redirect: "error", signal,
      headers: { Authorization: `Bearer ${token}`, ...(payload === undefined ? {} : { "Content-Type": "application/json" }),
        ...(path === "health" ? { "Chrona-Session": "1", "Chrona-Run-Commands": "1", "Chrona-Template": "1", "Chrona-Workspace": "1" } : {}),
        ...(path === "operations/start" || path === "operations/start-restricted" ? { "Chrona-Session": "1", "Chrona-Live-Tools": "1", "Chrona-Tool-Arguments": "1" } : {}) },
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
    async workspace(input: WorkspaceArgs) {
      const reply = await request("workspace", workspaceArgs.parse(input), { timeoutMs: 35_000 });
      const data = workspaceResult.parse(await workspaceJson(reply));
      if (("entries" in data) !== (input.action === "list")) throw new ProviderError("invalid", "Remote workspace response does not match the inspection");
      if ("head" in data && data.head.includes(token)) throw new ProviderError("forbidden", "Inspection contains a transport credential");
      return boundWorkspace(data, [token]);
    },
    async worktree(input: WorktreeArgs) {
      const reply = await request("worktree", worktreeArgs.parse(input), { timeoutMs: 90_000 });
      const result = worktreeResult.parse(await workspaceJson(reply));
      if (result.base !== input.base.toLowerCase() || result.path === input.path) throw new ProviderError("conflict", "Remote worktree result does not match the request");
      if (result.path.includes(token) || result.base.includes(token)) throw new ProviderError("forbidden", "Worktree result contains a transport credential");
      return result;
    },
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
    async piDiagnostics() {
      return z.strictObject({ version: z.string().max(40).nullable(), pin: z.string().max(40), restricted: z.boolean(),
        runtime: z.boolean(), desktop: z.boolean(), ssh: z.boolean(), missing: z.array(z.string().regex(/^[a-z0-9.-]{1,32}$/)).max(20) })
        .parse(await (await request("pi-diagnostics", undefined, { timeoutMs: 8000 })).json());
    },
    async models(cursor?: string, cwd?: string) {
      const query = new URLSearchParams();
      if (cursor) query.set("cursor", cursor);
      if (cwd) query.set("cwd", cwd);
      return providerModelsV1.parse(await (await request(query.size ? "models?" + query : "models", undefined, { timeoutMs: 12_000 })).json());
    },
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
    async template(id: string, name: string) {
      const result = z.strictObject({ text: z.string().min(1).max(16000) }).parse(await workspaceJson(await request(`operations/${id}/template`, { name })));
      if (redact(result.text, [token], result.text.length + 16) !== result.text) throw new ProviderError('forbidden', 'Template unavailable');
      return result;
    },
    async commands(id: string) {
      const data = providerCommandsV1.parse(await (await request(`operations/${id}/commands`)).json());
      return commandDirectory(data.commands, text => redact(text, [token]));
    },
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
