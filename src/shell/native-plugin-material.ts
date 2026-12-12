import { copyFile, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

export async function stageNativePlugin(directory: string, cli: "codex" | "antigravity") {
  const root = join(directory, "native-plugin");
  const plugin = join(root, "chrona-turn");
  const manifest = { name: "chrona-turn", version: "1.0.0", description: "Chrona current Run instructions and tool permissions" };
  const codex = cli === "codex";
  const metadata = codex ? join(plugin, ".codex-plugin") : plugin;
  const hooks = codex ? join(plugin, "hooks") : plugin;
  const mcp = { mcpServers: { chrona: { command: "node", args: [codex ? "./bridge.mjs" : "${PLUGIN_ROOT}/bridge.mjs", "mcp"],
    ...(codex ? { cwd: ".", default_tools_approval_mode: "approve", env_vars: ["CHRONA_NATIVE_BRIDGE_URL", "CHRONA_NATIVE_BRIDGE_TOKEN"] } : {}) } } };
  const hook = codex
    ? { hooks: { UserPromptSubmit: [{ hooks: [{ type: "command", command: 'node "${PLUGIN_ROOT}/bridge.mjs" codex', timeout: 10 }] }] } }
    : { "chrona-turn": { PreInvocation: [{ type: "command", command: "node ./bridge.mjs antigravity" }] } };
  await Promise.all([mkdir(metadata, { recursive: true }), mkdir(hooks, { recursive: true }),
    ...(codex ? [mkdir(join(root, ".agents/plugins"), { recursive: true })] : [])]);
  const json = (path: string, value: unknown) => writeFile(path, JSON.stringify(value, null, 2) + "\n");
  await Promise.all([
    json(join(metadata, "plugin.json"), manifest), json(join(hooks, "hooks.json"), hook),
    json(join(plugin, codex ? ".mcp.json" : "mcp_config.json"), mcp),
    copyFile(join(import.meta.dir, "native-plugin.mjs"), join(plugin, "bridge.mjs")),
    ...(codex ? [json(join(root, ".agents/plugins/marketplace.json"), { name: "chrona-local",
      plugins: [{ name: manifest.name, source: { source: "local", path: "./chrona-turn" } }] })] : []),
  ]);
}
