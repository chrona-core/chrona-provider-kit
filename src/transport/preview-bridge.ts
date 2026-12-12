import { z } from "zod";
import { createHttpTransfers } from "@chrona-org/sdk/transport";
import { PreviewAccessError, ProviderError } from "../shell/operations";
import { describePreviewPath, previewPathArgs, streamPreviewFile } from "./files";
import type { DirectoryBrowser } from "./directories";

export const previewRequest = previewPathArgs.extend({
  action: z.enum(["stat", "list", "content"]), revision: z.string().min(1).max(160).optional(), range: z.string().max(80).optional(),
});
export type PreviewRequest = z.infer<typeof previewRequest>;
const authenticatedRequest = previewRequest.extend({ token: z.string().regex(/^[0-9a-f]{64}$/) });

export async function readPreview(browser: DirectoryBrowser, input: PreviewRequest, signal: AbortSignal) {
  if (input.action === "content") {
    if (!input.revision) throw new ProviderError("invalid", "File revision is required");
    return streamPreviewFile(browser, input, input.revision, signal, input.range);
  }
  const entry = await describePreviewPath(browser, input);
  return Response.json(input.action === "list" && entry.kind === "directory" ? await browser.list(entry.path, false, true) : entry);
}

export function createPreviewBridge() {
  const transfers = createHttpTransfers();
  const pending = new Map<string, { expires: number; read: (signal: AbortSignal) => Promise<Response> }>();
  let server: ReturnType<typeof Bun.serve> | undefined;
  function offer(read: (signal: AbortSignal) => Promise<Response>) {
      const now = Date.now();
      for (const [id, item] of pending) if (item.expires <= now) pending.delete(id);
      if (pending.size >= 64) throw new ProviderError("capacity", "Too many pending file previews");
      server ??= Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
        const id = new URL(request.url).pathname.slice(1), item = pending.get(id);
        if (request.method !== "GET" || !item || item.expires <= Date.now()) return new Response(null, { status: 404 });
        pending.delete(id);
        try { return await item.read(request.signal); }
        catch (error) { return previewFailure(error); }
      } });
      const ref = crypto.randomUUID();
      pending.set(ref, { expires: now + 15_000, read });
      return { port: server.port, ref };
  }
  return {
    offer,
    async inspect(version: number, args: unknown, read: (input: PreviewRequest, signal: AbortSignal) => Promise<Response>) {
      if (version === 1) {
        const input = previewRequest.parse(args);
        return offer(signal => read(input, signal));
      }
      const { token, ...input } = authenticatedRequest.parse(args);
      const { port } = transfers.offer("GET", async request => {
        try { return await read(input, request.signal); }
        catch (error) { return previewFailure(error); }
      }, token);
      return { port };
    },
    stop() { pending.clear(); void server?.stop(true); server = undefined; transfers.close(); },
  };
}

export function previewFailure(error: unknown) {
  if (error instanceof z.ZodError) return Response.json({ code: "invalid" }, { status: 400 });
  if (error instanceof ProviderError) {
    const status = { invalid: 400, forbidden: 403, not_found: 404, conflict: 409, capacity: 429, unknown: 503 }[error.code];
    return Response.json({ code: error instanceof PreviewAccessError ? error.reason : error.code }, { status });
  }
  console.error(JSON.stringify({ component: "file-preview", event: "read_failed", error: error instanceof Error ? error.name : "unknown" }));
  return Response.json({ code: "unavailable" }, { status: 503 });
}
