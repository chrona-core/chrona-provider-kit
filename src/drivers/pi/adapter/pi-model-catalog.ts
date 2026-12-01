import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { createInterface } from "node:readline";
import { z } from "zod";
import { THINKING_LEVELS, providerModelsV1 } from "@chrona/contracts/steward";
import { inspectPiLaunch, piEnvironment, piLaunchConfig, type PiProviderOptions } from "./pi-launch";
import { launchPiProcess } from "./pi-process";

const model = z.object({ provider: z.string().min(1), id: z.string().min(1), name: z.string().optional() });
const catalog = z.object({ models: z.array(model) });
const state = z.object({ model: model.nullish(), thinkingLevel: z.enum(THINKING_LEVELS).optional() });
const thinking = z.object({ levels: z.array(z.enum(THINKING_LEVELS)).min(1) });
const reply = z.object({ type: z.literal("response"), id: z.string(), command: z.string(), success: z.boolean(), data: z.unknown() });

export async function piModelCatalog(options: PiProviderOptions, cursor?: string) {
  const config = piLaunchConfig(options);
  const error = await inspectPiLaunch(config, true);
  if (error) throw new Error(error);
  const child = (options.launch ?? launchPiProcess)({ file: config.command,
    args: ["--mode", "rpc", "--no-session", "--no-tools", "--no-extensions", "--no-skills", "--no-prompt-templates",
      ...config.resources.extensions.flatMap(extension => ["-e", extension])],
    cwd: existsSync(config.agentDir) ? config.agentDir : homedir(), env: piEnvironment(config), timeoutMs: 8000, helperPath: options.processHelper });
  let bytes = 0;
  child.stdout.on("data", (chunk: Buffer) => {
    bytes += chunk.byteLength;
    if (bytes > 2 * 1024 * 1024) child.kill("SIGKILL");
  });
  child.stderr.resume();
  child.stdin.on("error", () => child.kill("SIGKILL"));
  const reader = createInterface({ input: child.stdout, crlfDelay: Infinity });
  const lines = reader[Symbol.asyncIterator]();
  let sequence = 0;
  async function request(type: string, fields = {}) {
    const id = String(++sequence);
    const record = `${JSON.stringify({ id, type, ...fields })}\n`;
    child.stdin.write(record);
    // Pi can miss the initial read-only request while its RPC input is starting.
    const retry = type === "get_available_models" ? setInterval(() => child.stdin.write(record), 750) : undefined;
    try {
      for (;;) {
        const line = await lines.next();
        if (line.done) throw new Error(`Pi stopped before replying to ${type}`);
        let value: unknown;
        try { value = JSON.parse(line.value); }
        catch { throw new Error("Pi model catalog received an invalid RPC record"); }
        const response = reply.safeParse(value);
        if (response.success && response.data.id === id) {
          if (response.data.command !== type) throw new Error("Pi model catalog received an unmatched RPC reply");
          return response.data;
        }
      }
    } finally {
      clearInterval(retry);
    }
  }
  try {
    const available = catalog.parse((await request("get_available_models")).data).models;
    const current = state.parse((await request("get_state")).data);
    const byId = new Map(available.map(value => [`${value.provider}/${value.id}`, value]));
    const currentId = current.model ? `${current.model.provider}/${current.model.id}` : null;
    const configured = options.model;
    const matches = configured ? [...byId.entries()].filter(([id, candidate]) => id === configured || candidate.id === configured) : [];
    const defaultModel = configured ? (matches.length === 1 ? matches[0]![0] : null) : currentId;
    const ids = [...byId.keys()].sort().filter(id => cursor === undefined || id > cursor);
    const models = ids.slice(0, 20).map(id => ({ id, label: byId.get(id)!.name || id, effort: null as z.infer<typeof providerModelsV1>["models"][number]["effort"] }));
    // The catalog stays usable if Pi stalls while enriching optional thinking controls.
    const deadline = AbortSignal.timeout(2000);
    const expired = new Promise<null>(resolve => deadline.addEventListener("abort", () => resolve(null), { once: true }));
    for (const item of models) {
      const selected = byId.get(item.id)!;
      const set = await Promise.race([request("set_model", { provider: selected.provider, modelId: selected.id }), expired]);
      if (!set) break;
      if (!set.success) continue;
      const response = await Promise.race([request("get_available_thinking_levels"), expired]);
      if (!response) break;
      const levels = thinking.safeParse(response.data);
      if (!levels.success) continue;
      const details = await Promise.race([request("get_state"), expired]);
      if (!details) break;
      const { thinkingLevel } = state.parse(details.data);
      const preferred = options.thinking ?? thinkingLevel;
      item.effort = { options: levels.data.levels, default: preferred && levels.data.levels.includes(preferred) ? preferred : null };
    }
    return providerModelsV1.parse({ defaultModel, models, nextCursor: ids.length > models.length ? models.at(-1)!.id : null });
  } finally {
    reader.close();
    child.stdin.end();
    child.kill("SIGTERM");
    await child.closed;
  }
}
