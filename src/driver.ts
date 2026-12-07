import { z } from "zod";
import type { ProviderAdapter } from "@chrona/contracts/steward";
import type { remoteRun, remoteEvent, remoteOutcome, remoteHealth, toolResultInput } from "./transport/remote-protocol";

export type RemoteRun = z.infer<typeof remoteRun>;
export type RemoteEvent = z.infer<typeof remoteEvent>;
export type RemoteOutcome = z.infer<typeof remoteOutcome>;
export type RemoteHealth = z.infer<typeof remoteHealth>;
export type ToolResult = z.infer<typeof toolResultInput>["result"];
const json = z.json();
export type Json = z.infer<typeof json>;

export interface AgentSession {
  /** The canonical directory actually used, including the implicit context directory. */
  cwd?: string;
  done: Promise<RemoteOutcome>;
  inject(message: string): Promise<void>;
  abort(): Promise<void>;
  toolResult(callId: string, result: ToolResult): Promise<void>;
}

export interface ProviderDriver {
  health(): Promise<RemoteHealth>;
  listModels(cursor?: string): Promise<Json>;
  recoverStop?(operationId: string): Promise<RemoteOutcome | null>;
  restrictedConversationVersion?(fresh?: boolean): Promise<string | null>;
  startSession(input: RemoteRun, emit: (event: Exclude<RemoteEvent, { kind: "settled" }>) => void, beforeLaunch: () => void,
    restriction?: { piVersion: string }): Promise<AgentSession>;
}

export type AgentDriver = ProviderDriver;

export interface LocalProviderDriver<Options> {
  createProvider(options: Options): ProviderAdapter;
  close(): Promise<void>;
}
