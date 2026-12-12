import { randomUUID } from "node:crypto";
import { runtimeToolCallSchema, type RuntimeStart } from "../../internal/contracts/src/steward/index";
import { z } from "zod";
import { ProviderError } from "./operations";

type Definition = Omit<NonNullable<RuntimeStart["tools"]>[number], "reference">;
type ToolCall = z.infer<typeof runtimeToolCallSchema>;
export type TurnCallbacks = {
  instructions(): Promise<string[]>;
  tool(call: ToolCall): Promise<unknown>;
};

export function createNativeTurnBridge() {
  const token = randomUUID();
  let binding: { id: string; tools: readonly Definition[]; callbacks: TurnCallbacks; instructions?: Promise<string[]> } | undefined;
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, idleTimeout: 0, async fetch(request) {
    if (request.method !== "POST" || request.headers.get("authorization") !== `Bearer ${token}`) {
      return new Response(null, { status: 403 });
    }
    const path = new URL(request.url).pathname;
    if (path === "/ready") return Response.json({ version: 1 });
    const current = binding;
    if (path === "/tools") return Response.json({ binding: current?.id, tools: current?.tools.map(({ name, description, parameters }) => ({ name, description, inputSchema: parameters })) ?? [] });
    if (!current) return new Response(null, { status: 409 });
    try {
      if (path === "/hook") {
        const instructions = await (current.instructions ??= current.callbacks.instructions());
        if (binding !== current) return new Response(null, { status: 409 });
        return Response.json(instructions);
      }
      if (path === "/call") {
        const { binding: clientBinding, ...call } = runtimeToolCallSchema.extend({ binding: z.string().uuid() }).parse(await request.json());
        if (binding !== current || clientBinding !== current.id || !current.tools.some(tool => tool.name === call.name)) {
          return Response.json({ error: "Tool is outside the current Chrona Run binding" });
        }
        const output = await current.callbacks.tool(call);
        if (binding !== current) return new Response(null, { status: 409 });
        return Response.json({ output: output ?? null });
      }
      return new Response(null, { status: 404 });
    } catch (error) {
      console.error(JSON.stringify({ component: "provider-native-turn", event: "callback_failed", type: (error as Error).name }));
      return path === "/call" ? Response.json({ error: error instanceof ProviderError ? error.message : "Chrona tool call failed" })
        : new Response(null, { status: 503 });
    }
  } });
  return {
    env: { CHRONA_NATIVE_BRIDGE_URL: `http://127.0.0.1:${server.port}`, CHRONA_NATIVE_BRIDGE_TOKEN: token },
    bind(tools: readonly Definition[], callbacks: TurnCallbacks) {
      if (new Set(tools.map(tool => tool.name)).size !== tools.length) throw new ProviderError("invalid", "Chrona Run tool names collide");
      binding = { id: randomUUID(), tools, callbacks };
    },
    revoke() { binding = undefined; },
    close() { binding = undefined; server.stop(true); },
  };
}
