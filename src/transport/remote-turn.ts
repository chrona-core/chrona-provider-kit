import { randomUUID } from "node:crypto";
import { agentHookContribution } from "../../internal/contracts/src/steward/index";
import type { AgentDriver, ToolResult } from "../driver";
import type { TurnCallbacks } from "../shell/native-turn";
import { digestOf, ProviderError } from "../shell/operations";

export function remoteTurnCallbacks(emit: Parameters<AgentDriver["startSession"]>[1]) {
  const pending = new Map<string, PromiseWithResolvers<unknown>>();
  const delivered = new Map<string, string>();
  const callbacks: TurnCallbacks = {
    async instructions() {
      const callId = randomUUID(), reply = Promise.withResolvers<unknown>();
      pending.set(callId, reply);
      const timer = setTimeout(() => reply.resolve([]), 1700);
      try {
        emit({ kind: "before_agent_start", callId });
        const output = await reply.promise;
        return Array.isArray(output) ? output.slice(0, 4).flatMap(value => {
          const { system } = agentHookContribution.parse(value);
          return system ? [system] : [];
        }) : [];
      } finally { clearTimeout(timer); pending.delete(callId); }
    },
    async tool({ name, args, key, timeoutSeconds }) {
      const callId = randomUUID(), reply = Promise.withResolvers<unknown>();
      pending.set(callId, reply);
      try {
        emit({ kind: "tool_call", callId, name, args, key, timeoutSeconds });
        return await reply.promise;
      } finally { pending.delete(callId); }
    },
  };
  return {
    callbacks,
    async toolResult(callId: string, result: ToolResult) {
      const digest = digestOf(result), replay = delivered.get(callId);
      if (replay === digest) return;
      const reply = pending.get(callId);
      if (replay || !reply) throw new ProviderError("conflict", "Result does not match a pending Chrona call");
      delivered.set(callId, digest);
      if ("error" in result) reply.reject(new Error(result.error));
      else reply.resolve(result.output);
    },
    revoke() {
      for (const reply of pending.values()) reply.reject(new Error("Chrona Run ended"));
      pending.clear();
    },
  };
}
