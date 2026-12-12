import { z } from "zod";
import { transcriptRedactor } from "./adapter/transcript-redaction";
import { THINKING_LEVELS } from "../../../internal/contracts/src/steward/index";

const sourceSchema = z.enum(["configuration", "host", "profile", "pi-default"]);
export const profileSourceSchema = z.enum(["configuration", "host.agentDir", "env.PI_CODING_AGENT_DIR", "default.HOME/.pi/agent"]);
export const effectiveSchema = z.object({
  profile: z.string(), profileSource: profileSourceSchema, profileStatus: z.enum(["available", "unavailable"]),
  model: z.string().nullable(), modelSource: sourceSchema, thinking: z.enum(THINKING_LEVELS).nullable(), thinkingSource: sourceSchema,
  warnings: z.array(z.string()),
}).strict();

export const launchConfigurationSchema = z.object({ revision: z.string().regex(/^[a-f0-9]{64}$/), configurationRevision: z.string().regex(/^[a-f0-9]{64}$/), effective: effectiveSchema.omit({ warnings: true }).extend({
  modelSource: z.enum(["configuration", "host", "profile", "pi-default", "run", "kernel"]),
  thinkingSource: z.enum(["configuration", "host", "profile", "pi-default", "run"]),
}) }).strict();
export type LaunchConfiguration = z.infer<typeof launchConfigurationSchema>;

// Reject text/URLs/credential assignments rather than returning arbitrary profile strings.
export const safeId = (value: string) => /^[a-zA-Z0-9][a-zA-Z0-9._:/@+-]{0,249}$/.test(value)
  && !value.includes("://") && transcriptRedactor()(value, 500) === value;
export const modelSchema = z.string().trim().min(1).max(500).refine(value => value.split("/").every(safeId), "Invalid model ID");
export const completionInput = z.object({
  commandKey: z.string().min(1).max(128), configurationRevision: z.string().min(1).max(128).optional(), model: modelSchema.optional(), thinking: z.enum(THINKING_LEVELS).optional(),
  system: z.string().max(20_000).optional(), prompt: z.string().trim().min(1).max(200_000),
  maxOutputTokens: z.number().int().min(1).max(32_000), timeoutMs: z.number().int().min(1).max(600_000).default(120_000),
}).strict();
