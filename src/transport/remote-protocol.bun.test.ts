import { expect, test } from "bun:test";
import fc from "fast-check";
import type { RemoteEvent } from "../driver";
import { eventFrame, remoteRun, toolResultInput } from "./remote-protocol";

const text = fc.fullUnicodeString({ maxLength: 80 });
const callId = fc.string({ minLength: 1, maxLength: 200 });
const seq = fc.integer({ min: 1, max: Number.MAX_SAFE_INTEGER });

test("remote event frames round-trip each event kind over JSON", () => {
  const json = fc.oneof(fc.constant(null), fc.boolean(), fc.integer(), text);
  fc.assert(fc.property(seq, text, text, callId, fc.array(json, { maxLength: 5 }), fc.integer({ min: 1, max: 86_430 }),
    (seq, text, at, callId, value, timeoutSeconds) => {
      const events: RemoteEvent[] = [
        { kind: "transcript_item", item: { kind: "text", at, text } },
        { kind: "live_partial", text },
        { kind: "tool_call", callId, name: "m_fixture_read", args: { value }, key: callId, timeoutSeconds },
        { kind: "before_agent_start", callId },
        { kind: "settled", outcome: { outcome: "failed", sessionId: callId, error: text } },
        { kind: "settled", outcome: { outcome: "finished", sessionId: callId, error: null, stopEvidence: "provider_idle" } },
      ];
      for (const event of events) {
        const frame = { seq, event };
        expect(eventFrame.parse(JSON.parse(JSON.stringify(frame)))).toEqual(frame);
      }
    }));
});

test("remote event frames reject invalid sequences and unknown event kinds", () => {
  const invalidSequence = fc.oneof(fc.integer({ max: 0 }), fc.integer({ min: 1, max: 10_000 }).map(value => value + 0.5),
    fc.integer({ min: 1, max: 100 }).map(value => Number.MAX_SAFE_INTEGER + value));
  fc.assert(fc.property(invalidSequence, seq, text, (invalid, valid, text) => {
    expect(eventFrame.safeParse({ seq: invalid, event: { kind: "live_partial", text } }).success).toBe(false);
    expect(eventFrame.safeParse({ seq: valid, event: { kind: `unknown_${text}`, text } }).success).toBe(false);
  }));
  expect(eventFrame.safeParse({ seq: 1, event: { kind: "before_agent_start" } }).success).toBe(false);
  expect(eventFrame.safeParse({ seq: 1, event: { kind: "settled", outcome: {
    outcome: "finished", sessionId: null, error: null, stopEvidence: "unverified",
  } } }).success).toBe(false);
});

test("remote runs admit the hook flag and tool catalog without local delegation references", () => {
  const tool = { name: "m_fixture_read", description: "Read", parameters: {} };
  const run = { operationId: "fixture", contextKey: "a".repeat(64), deadline: null, sessionId: null, prompt: "hello", systemPrompt: "" };
  expect(remoteRun.parse({ ...run, beforeAgentStart: true, tools: [] })).toEqual({ ...run, beforeAgentStart: true, tools: [] });
  const fullCatalog = Array.from({ length: 2000 }, (_, index) => ({ ...tool, name: `${tool.name}_${index}` }));
  expect(remoteRun.parse({ ...run, tools: fullCatalog }).tools).toEqual(fullCatalog);
  expect(remoteRun.safeParse({ ...run, tools: [...fullCatalog, tool] }).success).toBe(false);
  expect(remoteRun.safeParse({ ...run, beforeAgentStart: false, tools: [] }).success).toBe(false);
  expect(remoteRun.safeParse({ ...run, tools: [{ ...tool, reference: "11111111-1111-4111-8111-111111111111" }] }).success).toBe(false);
  expect(toolResultInput.safeParse({ callId: "hook", result: { output: [], error: "failed" } }).success).toBe(false);
});
