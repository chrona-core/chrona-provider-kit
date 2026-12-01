import { runtimeEventSchema, type RuntimeEvent } from "@chrona/contracts/steward";

export type RuntimeCall = (target: string, args: Record<string, unknown>) => Promise<unknown>;
export function runtimeBridge(call: RuntimeCall) {
  return {
    event(callbackId: string, event: RuntimeEvent) {
      return call("runtime-callback.event", { callbackId, event: runtimeEventSchema.parse(event) });
    },
    tool(reference: string, args: Record<string, unknown>, key: string, timeoutSeconds?: number) {
      return call("tool-delegation.invoke", { reference, args, key, ...(timeoutSeconds === undefined ? {} : { timeoutSeconds }) });
    },
  };
}
