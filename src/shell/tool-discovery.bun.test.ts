import { expect, test } from "bun:test";
import { createMetaToolProxy, formatDeferredToolPrompt, namespaceAliases } from "./tool-discovery";

const chat = { name: "module_chat", description: " Chat\n conversation tools. " };
const list = { name: "m_chat_list", description: "List conversations.\nDetails.", namespace: chat,
  parameters: { type: "object", properties: { projectId: { type: "string" } } } };
const read = { name: "m_chat_read", description: "Read a conversation.", namespace: chat,
  parameters: { type: "object", required: ["id"] } };
const direct = { ...read, name: "m_mind_read", direct: true, namespace: { name: "module_mind", description: "Mind" } };

test("formats deferred tool short names and provider-specific instructions", () => {
  for (const [mode, instruction] of [["codemode", 'describeNamespace("<group>")'],
    ["search", "m_chat_list m_chat_read"], ["proxy", "chrona_call"]] as const) {
    const prompt = formatDeferredToolPrompt([read, direct, list], mode);
    expect(prompt).toContain("- module_chat (chat): Chat conversation tools. [tools: read, list]");
    expect(prompt).toContain(instruction);
    expect(prompt).not.toContain("module_mind");
  }
  expect(formatDeferredToolPrompt([direct], "codemode")).toBe("");
  expect(namespaceAliases("module_memory_local", "m_memory_local_transcript_page")).toEqual({
    aliases: ["memory_local", "memory-local"], shortName: "transcript_page",
  });
  expect(namespaceAliases("module_chat", "other_tool").shortName).toBe("other_tool");
});

test("proxy exposes the full group, schema lookups and ranked keyword matches", async () => {
  const { directTools, metaTools } = createMetaToolProxy([list, read, direct,
    ...Array.from({ length: 20 }, (_, i) => ({ ...read, name: `m_chat_op_${i}` }))], async () => null);
  const catalog = metaTools.find(tool => tool.name === "chrona_tools")!;
  expect(directTools).toEqual([direct]);
  for (const group of ["CHAT", "module_chat"]) {
    const entries = await catalog.execute("catalog", { group });
    expect(entries).toHaveLength(22);
    expect(entries[1]).toEqual({ name: "m_chat_read", summary: "Read a conversation.", required: ["id"] });
  }
  expect(await catalog.execute("describe", { describe: ["m_chat_list", "chat.list", "m_hidden_read"] })).toEqual(
    Array.from({ length: 2 }, () => ({ name: list.name, description: list.description, parameters: list.parameters })));
  const results = await catalog.execute("query", { query: "conversation projectId" });
  expect(results[0]).toEqual({ name: list.name, summary: "List conversations.", required: [] });
});

test("proxy forwards the call key and timeout only for authorized deferred tools", async () => {
  const requests: unknown[] = [];
  const invoke = async (request: unknown) => { requests.push(request); return { ok: true }; };
  const { metaTools } = createMetaToolProxy([list, direct], invoke);
  const call = metaTools.find(tool => tool.name === "chrona_call")!;
  expect(await call.execute("proxyCallId", { name: "chat.list", args: {}, timeoutSeconds: 120 })).toEqual({ ok: true });
  for (const name of ["m_hidden_read", direct.name]) {
    await expect(call.execute("denied", { name, args: {} })).rejects.toThrow("Unknown deferred Chrona tool");
  }
  await expect(call.execute("", { name: list.name, args: {} })).rejects.toThrow();
  await expect(call.execute("invalid-timeout", { name: list.name, args: {}, timeoutSeconds: 0 })).rejects.toThrow();
  expect(requests).toEqual([{ name: "m_chat_list", args: {}, key: "proxyCallId", timeoutSeconds: 120 }]);
  expect(createMetaToolProxy([direct], invoke).metaTools).toEqual([]);
});
