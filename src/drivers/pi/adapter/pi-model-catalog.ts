import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { createInterface } from "node:readline";
import { z } from "zod";
import { THINKING_LEVELS, providerModelsV1 } from "../../../../internal/contracts/src/steward/index";
import { inspectPiLaunch, piEnvironment, piLaunchConfig, type PiProviderOptions } from "./pi-launch";
import { launchPiProcess } from "./pi-process";

const model = z.object({ provider: z.string().min(1), id: z.string().min(1), name: z.string().optional(),
  reasoning: z.boolean().optional(), thinkingLevelMap: z.record(z.string(), z.string().nullable()).optional(),
});
const catalog = z.object({ models: z.array(model) });
const state = z.object({ model: model.nullish(), thinkingLevel: z.enum(THINKING_LEVELS).optional() });
const thinking = z.object({ levels: z.array(z.enum(THINKING_LEVELS)).min(1) });
const reply = z.object({ type: z.literal("response"), id: z.string(), command: z.string(), success: z.boolean(), data: z.unknown() });

type ModelCatalog = Pick<z.infer<typeof providerModelsV1>, "defaultModel" | "models">;
type Effort = NonNullable<ModelCatalog["models"][number]["effort"]>;
type ThinkingLevel = (typeof THINKING_LEVELS)[number];

function effort(levels: ThinkingLevel[], preferred?: ThinkingLevel): Effort {
  return { options: levels, default: preferred && levels.includes(preferred) ? preferred : null };
}

export function piModelCatalogPage({ defaultModel, models }: ModelCatalog, cursor?: string) {
  const start = cursor === undefined ? 0 : models.findIndex(model => model.id > cursor);
  const page = start < 0 ? [] : models.slice(start, start + 20);
  return providerModelsV1.parse({ defaultModel, models: page, nextCursor: start >= 0 && start + page.length < models.length ? page.at(-1)!.id : null });
}

export async function piModelCatalog(options: PiProviderOptions, cursor?: string) {
  return piModelCatalogPage(await readPiModelCatalog(options), cursor);
}

export async function readPiModelCatalog(options: PiProviderOptions, cwd?: string): Promise<ModelCatalog> {
  const config = piLaunchConfig({ ...options, command: options.catalogCommand ?? options.command });
  const error = await inspectPiLaunch(config, true);
  if (error) throw new Error(error);
  const child = (options.launch ?? launchPiProcess)({ file: config.command,
    args: ["--mode", "rpc", "--no-session", "--no-tools", "--no-extensions", "--no-skills", "--no-prompt-templates",
      // Modern Pi can refresh its catalog over the network on startup.
      ...(/^1\.(?:[89]|[1-9]\d+)\./.test(config.version) ? ["--offline", "--no-mcp", "--no-context-files", "--no-themes"] : []),
      ...config.resources.extensions.flatMap(extension => ["-e", extension])],
    cwd: cwd ?? (existsSync(config.agentDir) ? config.agentDir : homedir()), env: piEnvironment(config), timeoutMs: 8000, helperPath: options.processHelper });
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
    const retry = sequence === 1 ? setInterval(() => child.stdin.write(record), 100) : undefined;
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
    const current = state.parse((await request("get_state")).data);
    const available = catalog.parse((await request("get_available_models")).data).models;
    const byId = new Map(available.map(value => [`${value.provider}/${value.id}`, value]));
    const currentId = current.model ? `${current.model.provider}/${current.model.id}` : null;
    const configured = options.model;
    const matches = configured ? [...byId.entries()].filter(([id, candidate]) => id === configured || candidate.id === configured) : [];
    const defaultModel = configured ? (matches.length === 1 ? matches[0]![0] : null) : currentId;
    const models: ModelCatalog["models"] = [...byId.keys()].sort().map(id => ({ id, label: byId.get(id)!.name || id, effort: null }));
    // The catalog stays usable if Pi stalls while enriching optional thinking controls.
    const deadline = AbortSignal.timeout(2000);
    const expired = new Promise<null>(resolve => deadline.addEventListener("abort", () => resolve(null), { once: true }));
    for (const item of models) {
      const selected = byId.get(item.id)!;
      const preferred = options.thinking ?? (item.id === currentId ? current.thinkingLevel : undefined);
      let levels: ThinkingLevel[] | undefined;
      // Pi 1.8.0 computes its supported levels from these two catalog fields.
      if (config.version === "1.8.0") {
        if (selected.reasoning === false) {
          item.effort = effort(["off"], options.thinking ?? "off");
          continue;
        }
        if (selected.reasoning) {
          const mapping = selected.thinkingLevelMap;
          levels = THINKING_LEVELS.filter(level => mapping?.[level] !== null &&
            (level !== "xhigh" && level !== "max" || mapping?.[level] !== undefined));
          if (levels.length) item.effort = effort(levels, preferred);
          if (item.effort && preferred !== undefined) continue;
        }
      }
      if (deadline.aborted) continue;
      const set = await Promise.race([request("set_model", { provider: selected.provider, modelId: selected.id }), expired]);
      if (!set?.success) continue;
      if (!levels?.length) {
        const response = await Promise.race([request("get_available_thinking_levels"), expired]);
        const parsed = thinking.safeParse(response?.data);
        if (!parsed.success) continue;
        levels = parsed.data.levels;
      }
      const details = options.thinking === undefined ? await Promise.race([request("get_state"), expired]) : null;
      if (options.thinking !== undefined || details) item.effort = effort(levels, options.thinking ?? state.parse(details?.data).thinkingLevel);
    }
    return { defaultModel, models };
  } finally {
    reader.close();
    child.stdin.end();
    child.kill("SIGTERM");
    await child.closed;
  }
}
