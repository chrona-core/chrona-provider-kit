import { runtimeToolCallSchema, type RuntimeStart } from "../../internal/contracts/src/steward/index";
import type { z } from "zod";
import { namespaceAliases } from "./tool-namespace";

export { namespaceAliases } from "./tool-namespace";

type Definition = Omit<NonNullable<RuntimeStart["tools"]>[number], "reference">;
type RuntimeToolCall = z.infer<typeof runtimeToolCallSchema>;
type DiscoveryMode = "codemode" | "search" | "proxy";

const instructions: Record<DiscoveryMode, string> = {
  codemode: 'Use tool_search with exact names (e.g. "m_chat_list") to load tools for direct calls. For multi-step calls or filtering, use codemode: describeNamespace("<group>"), describeTool("m_<group>_<tool>"), and await tools.m_<group>_<tool>(args).',
  search: 'Use tool_search with exact names (e.g. "m_chat_list m_chat_read") or English operation words to load tool schemas before calling them.',
  proxy: 'Use chrona_tools to browse a group or describe argument schemas, then chrona_call to execute a tool.',
};

export function formatDeferredToolPrompt(tools: readonly Definition[], mode: DiscoveryMode): string {
  const groups = new Map<string, { description: string; names: string[] }>();
  for (const { name, direct, namespace } of tools) {
    if (direct || !namespace) continue;
    let group = groups.get(namespace.name);
    if (!group) {
      group = { description: namespace.description.replace(/\s+/g, " ").trim().slice(0, 240), names: [] };
      groups.set(namespace.name, group);
    }
    group.names.push(namespaceAliases(namespace.name, name).shortName ?? name);
  }
  if (!groups.size) return "";
  const lines = [...groups].map(([name, { description, names }]) => {
    const alias = namespaceAliases(name).aliases[0];
    return `- ${name}${alias ? ` (${alias})` : ""}: ${description} [tools: ${names.join(", ")}]`;
  });
  return [`Chrona tools are named m_<group>_<tool> and loaded on demand. ${instructions[mode]}`, ...lines].join("\n");
}

type DiscoverArgs = { group?: string; query?: string; describe?: string[] };
type CallArgs = Pick<RuntimeToolCall, "name" | "args" | "timeoutSeconds">;
const words = (value: string) => value.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];

export function createMetaToolProxy(tools: readonly Definition[], invoke: (request: RuntimeToolCall) => Promise<unknown>) {
  const directTools = tools.filter(tool => tool.direct);
  const deferred = tools.filter(tool => !tool.direct);
  const byName = new Map(deferred.map(tool => [tool.name, tool]));
  const lookup = (name: string) => byName.get(name) ?? (name.includes(".")
    ? byName.get(`m_${name.replaceAll(".", "_").replaceAll("-", "_")}`) : undefined);

  const catalog = {
    name: "chrona_tools" as const,
    description: "Browse authorized Chrona tools by group or keyword, or look up their argument schemas by name.",
    parameters: {
      type: "object",
      properties: { group: { type: "string" }, query: { type: "string" }, describe: { type: "array", items: { type: "string" } } },
    },
    async execute(_key: string, { group, query, describe }: DiscoverArgs) {
      if (describe) return describe.flatMap(name => {
        const tool = lookup(name);
        return tool ? [{ name: tool.name, description: tool.description, parameters: tool.parameters }] : [];
      });
      const terms = words(query ?? "");
      const matchingGroup = group?.toLowerCase();
      return deferred.filter(({ namespace }) => !matchingGroup || namespace &&
        [namespace.name, ...namespaceAliases(namespace.name).aliases].some(name => name.toLowerCase() === matchingGroup))
        .map(tool => {
          const text = [tool.name, tool.description, tool.namespace?.description,
            ...Object.keys(tool.parameters.properties ?? {})].join(" ").toLowerCase();
          const score = terms.filter(term => text.includes(term)).length;
          const required = Array.isArray(tool.parameters.required) ? tool.parameters.required : [];
          return { score, entry: { name: tool.name, summary: tool.description.trim().split(/\r?\n/)[0], required } };
        })
        .filter(({ score }) => !terms.length || score > 0)
        .sort((left, right) => right.score - left.score)
        .map(({ entry }) => entry);
    },
  };
  const call = {
    name: "chrona_call" as const,
    description: "Call an authorized Chrona tool with its arguments.",
    parameters: {
      type: "object",
      properties: { name: { type: "string" }, args: { type: "object" }, timeoutSeconds: { type: "integer", minimum: 1, maximum: 600 } },
      required: ["name", "args"],
    },
    async execute(key: string, { name, args, timeoutSeconds }: CallArgs) {
      const tool = lookup(name);
      if (!tool) throw new Error(`Unknown deferred Chrona tool: ${name}`);
      return invoke(runtimeToolCallSchema.parse({ name: tool.name, args, key, ...(timeoutSeconds === undefined ? {} : { timeoutSeconds }) }));
    },
  };
  return { directTools, metaTools: deferred.length ? [catalog, call] : [] };
}
