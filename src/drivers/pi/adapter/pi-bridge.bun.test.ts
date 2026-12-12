import { expect, test } from "bun:test";
import { createLoopbackChannel } from "@chrona-org/sdk/transport";
import bridge from "../resources/chrona-tools";

test("Pi registers the injected tools and forwards keyed requests over the Run channel", async () => {
  const requests: unknown[] = [];
  let bound = Promise.withResolvers<void>();
  let heldHook: PromiseWithResolvers<{ id: string; binding: string }> | undefined;
  const parameters = { type: "object", properties: { text: { type: "string" } }, required: ["text"] };
  const namespace = { name: "module_demo", description: "Demo tools" };
  const definition = { name: "m_demo_echo", description: " Echo text\r\nMore details. ", parameters, namespace };
  const receipt = { name: "m_modules_receipt", description: "Read receipt", direct: true, parameters: { anyOf: [{ ...parameters, additionalProperties: false }] } };
  const definitions = [definition, receipt, ...Array.from({ length: 102 }, (_, i) => ({ ...definition, name: `m_demo_tool_${i}` })),
    { ...definition, name: "m_author_submit", minimumWaitSeconds: 86_430 }];
  const channel = await createLoopbackChannel({ onMessage(raw) {
    const { id, request, hook, binding, bound: acknowledged } = raw as { id: string; request: { args: { text: string } }; hook?: string; binding: string; bound?: string | null };
    if (acknowledged !== undefined) { bound.resolve(); return; }
    if (hook) {
      if (heldHook) heldHook.resolve({ id, binding });
      else channel.send({ id, output: [{ system: "QQ role", reference: "One-turn reference" }] });
      return;
    }
    requests.push(request);
    if (request.args.text === "fail") channel.send({ id, error: "forbidden: tool is outside the Run binding" });
    else channel.send({ id, output: { text: request.args.text } });
  } });
  const env = [process.env.CHRONA_TOOL_CHANNEL, process.env.CHRONA_TOOL_CHANNEL_TOKEN];
  process.env.CHRONA_TOOL_CHANNEL = channel.endpoint;
  process.env.CHRONA_TOOL_CHANNEL_TOKEN = channel.token;
  try {
    const tools: Parameters<Parameters<typeof bridge>[0]["registerTool"]>[0][] = [];
    let onStart: (() => void) | undefined;
    let beforeStart!: (event: { systemPrompt: string }) => Promise<{ systemPrompt: string } | undefined>;
    let context!: (event: { messages: unknown[] }) => { messages: unknown[] } | undefined;
    let active = ["read"];
    await Promise.all([bridge({ registerTool: tool => tools.push(tool), on: (event, handler) => {
      if (event === "session_start") onStart = handler as typeof onStart;
      if (event === "before_agent_start") beforeStart = handler as typeof beforeStart;
      if (event === "context") context = handler as typeof context;
    },
      getActiveTools: () => active, setActiveTools: names => { active = names; } }),
    channel.ready.then(() => channel.send({ deferred: true, tools: definitions }))]);
    onStart!();
    expect(active).toEqual(["read", receipt.name]);
    expect(tools.map(tool => tool.name)).toEqual(definitions.map(tool => tool.name));
    expect(tools.filter(tool => tool.exposure === "direct").map(tool => tool.name)).toEqual([receipt.name]);
    expect(tools.at(-1)).toMatchObject({ name: "m_author_submit", exposure: "deferred" });
    expect(tools[0]).toMatchObject({ namespace: { ...namespace, aliases: ["demo"] }, promptSnippet: "Echo text", outputSchema: {} });
    expect(tools[1]!.parameters).toEqual(receipt.parameters);
    const [tool] = tools;
    expect(tool.parameters).toMatchObject({ ...parameters, properties: { ...parameters.properties, timeoutSeconds: { type: "integer" } } });
    expect(await tool.execute("same-key", { text: "hello", timeoutSeconds: 12 })).toEqual({ content: [{ type: "text", text: '{"text":"hello"}' }],
      details: undefined, structuredContent: { text: "hello" } });
    expect(requests).toEqual([{ name: definition.name, args: { text: "hello" }, key: "same-key", timeoutSeconds: 12 }]);
    await expect(tool.execute("forbidden-key", { text: "fail" })).rejects.toThrow("outside the Run binding");
    await expect(tool.execute("cancelled-key", { text: "hello" }, AbortSignal.abort())).rejects.toThrow();
    expect(requests).toHaveLength(2);
    await tools.at(-1)!.execute("confirmed", { text: "hello", timeoutSeconds: 12 });
    expect(requests.at(-1)).toEqual({ name: "m_author_submit", args: { text: "hello" }, key: "confirmed", timeoutSeconds: 12 });
    const longText = `${"x".repeat(31_000)}${channel.token}tail`;
    const result = await tool.execute("large-result", { text: longText });
    expect(result.content[0]?.text).toContain("[Chrona tool result truncated");
    expect(result.structuredContent).toEqual({ text: `${"x".repeat(31_000)}[redacted]tail` });
    const messages = [{ role: "user", content: "  Exact user text\n" }];
    expect(await beforeStart({ systemPrompt: "Base" })).toEqual({ systemPrompt: "Base\n\nQQ role" });
    expect(context({ messages })?.messages).toEqual([...messages, expect.objectContaining({ role: "custom", content: expect.stringContaining("One-turn reference") })]);
    expect(messages).toHaveLength(1);
    for (const binding of [null, "next-run"]) {
      bound = Promise.withResolvers<void>();
      channel.send({ binding });
      await bound.promise;
      expect(context({ messages })).toBeUndefined();
    }
    heldHook = Promise.withResolvers();
    const pendingHook = beforeStart({ systemPrompt: "Next prompt" });
    const oldRequest = await heldHook.promise;
    expect(oldRequest.binding).toBe("next-run");
    bound = Promise.withResolvers<void>();
    channel.send({ binding: "replacement-run" });
    await bound.promise;
    channel.send({ id: oldRequest.id, output: [{ system: "Stale instruction", reference: "Stale data" }] });
    expect(await pendingHook).toBeUndefined();
    expect(context({ messages })).toBeUndefined();
    heldHook = undefined;
    expect(await beforeStart({ systemPrompt: "Replacement prompt" })).toEqual({ systemPrompt: "Replacement prompt\n\nQQ role" });
    expect(context({ messages })?.messages).toEqual([...messages, expect.objectContaining({ content: expect.stringContaining("One-turn reference") })]);
  } finally {
    for (const [i, key] of ["CHRONA_TOOL_CHANNEL", "CHRONA_TOOL_CHANNEL_TOKEN"].entries()) {
      if (env[i] === undefined) delete process.env[key];
      else process.env[key] = env[i];
    }
    await channel.close();
  }
});
