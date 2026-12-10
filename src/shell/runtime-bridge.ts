import { randomUUID } from "node:crypto";
import { providerAnswerSchema, runtimeEventSchema, type ProviderQuestion, type RuntimeEvent } from "@chrona/contracts/steward";

export type RuntimeCall = (target: string, args: Record<string, unknown>) => Promise<unknown>;
export function runtimeBridge(call: RuntimeCall) {
  const event = (callbackId: string, value: RuntimeEvent) => call("runtime-callback.event", { callbackId, event: runtimeEventSchema.parse(value) });
  const cancelled = { decision: "cancel" } as const;
  return {
    event,
    async question(callbackId: string, value: ProviderQuestion, signal: AbortSignal, report: (name: string, error: unknown) => void) {
      if (signal.aborted) return cancelled;
      const requestId = randomUUID();
      const interrupt = () => {
        void event(callbackId, { kind: "interrupt", requestId }).catch(error => report("interaction_interrupt_failed", error));
      };
      signal.addEventListener("abort", interrupt, { once: true });
      try {
        const answer = await event(callbackId, { kind: "question", requestId, value });
        return signal.aborted ? cancelled : providerAnswerSchema.parse(answer);
      } catch (error) {
        report("interaction_question_failed", error);
        return cancelled;
      } finally { signal.removeEventListener("abort", interrupt); }
    },
    tool(reference: string, args: Record<string, unknown>, key: string, timeoutSeconds?: number) {
      return call("tool-delegation.invoke", { reference, args, key, ...(timeoutSeconds === undefined ? {} : { timeoutSeconds }) });
    },
  };
}
