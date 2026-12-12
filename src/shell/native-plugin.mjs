import { randomUUID } from "node:crypto";
import { createInterface } from "node:readline";

const mode = process.argv[2];
const url = process.env.CHRONA_NATIVE_BRIDGE_URL;
const token = process.env.CHRONA_NATIVE_BRIDGE_TOKEN;
const lines = createInterface({ input: process.stdin });
const send = value => process.stdout.write(`${JSON.stringify(value)}\n`);

async function call(path, data, timeout = 5000) {
  if (!url || !token) throw new Error("Chrona Run bridge is unavailable");
  const response = await fetch(`${url}${path}`, {
    method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: data === undefined ? undefined : JSON.stringify(data), signal: AbortSignal.timeout(timeout),
  });
  if (!response.ok) throw new Error("Chrona Run bridge rejected the request");
  return response.json();
}

if (mode === "codex" || mode === "antigravity") {
  // Consume the hook event without copying its prompt or transcript information.
  for await (const _ of lines) { /* drain stdin */ }
  if (!url || !token) process.exit(0);
  try {
    const instructions = await call("/hook");
    const text = instructions.join("\n\n");
    send(mode === "codex"
      ? { hookSpecificOutput: { hookEventName: "UserPromptSubmit", ...(text ? { additionalContext: text } : {}) } }
      : { injectSteps: text ? [{ systemMessage: { systemMessage: text } }] : [] });
  } catch {
    const reason = "Chrona could not obtain instructions for this turn";
    send(mode === "codex" ? { decision: "block", reason } : { terminationBehavior: "terminate", injectSteps: [{ errorMessage: { userMessage: reason } }] });
  }
} else {
  const protocol = "2024-11-05";
  let binding;
  async function receive({ id, method, params }) {
    if (id === undefined) return;
    const reply = result => send({ jsonrpc: "2.0", id, result });
    if (method === "initialize") return reply({ protocolVersion: protocol, capabilities: { tools: {} }, serverInfo: { name: "chrona-turn", version: "1.0.0" } });
    if (method === "ping") return reply({});
    if (method === "tools/list") {
      if (!url || !token) return reply({ tools: [] });
      const current = await call("/tools");
      binding = current.binding;
      return reply({ tools: current.tools });
    }
    if (method === "tools/call") {
      if (!binding) return reply({ content: [{ type: "text", text: "Chrona Run is inactive" }], isError: true });
      const result = await call("/call", { binding, name: params.name, args: params.arguments ?? {}, key: randomUUID() }, 86435000);
      return reply({ content: [{ type: "text", text: result.error ?? JSON.stringify(result.output) }], ...(result.error ? { isError: true } : {}) });
    }
    send({ jsonrpc: "2.0", id, error: { code: -32601, message: "Unsupported Chrona MCP method" } });
  }
  lines.on("line", line => {
    let request;
    try { request = JSON.parse(line); }
    catch { send({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Invalid JSON" } }); return; }
    void receive(request).catch(() => send({ jsonrpc: "2.0", id: request?.id ?? null, error: { code: -32603, message: "Chrona Run bridge is unavailable" } }));
  });
}
