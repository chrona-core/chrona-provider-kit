import { z } from "zod";
import { PreviewAccessError, ProviderError } from "../shell/operations";
import { previewPathArgs } from "./files";

export const previewRequest = previewPathArgs.extend({
  action: z.enum(["stat", "list", "content"]), revision: z.string().min(1).max(160).optional(), range: z.string().max(80).optional(),
});
export type PreviewRequest = z.infer<typeof previewRequest>;

export function createPreviewBridge() {
  const pending = new Map<string, { expires: number; read: (signal: AbortSignal) => Promise<Response> }>();
  let server: ReturnType<typeof Bun.serve> | undefined;
  return {
    offer(read: (signal: AbortSignal) => Promise<Response>) {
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
    },
    stop() { pending.clear(); void server?.stop(true); server = undefined; },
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
