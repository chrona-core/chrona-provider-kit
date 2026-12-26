import { z } from "zod";
import { sessionEventSchema, runtimeHealthSchema, runtimeOutcomeSchema, runtimeStartSchema, runtimeToolSchema, runtimeTranscriptSchema, subagentProjectionSchema } from "../../internal/contracts/src/steward/index";

export const remoteDriver = z.enum(["pi", "codex"]);
export type RemoteDriver = z.infer<typeof remoteDriver>;
export const driverLabels = { pi: "Pi", codex: "Codex" } satisfies Record<RemoteDriver, string>;

export const operationId = z.string().regex(/^[\w-]{1,128}$/);
export const sha256 = z.string().regex(/^[0-9a-f]{64}$/);
const toolName = z.string().regex(/^m_[\w-]{1,62}$/);
const callId = z.string().min(1).max(200);
// Only data needed by the remote driver crosses the network. Local paths,
// callback handles and tool-delegation references stay on the bridge.
export const remoteRun = runtimeStartSchema.pick({ prompt: true, systemPrompt: true, deadline: true,
  sessionId: true, model: true, providerOptions: true, images: true }).extend({
  beforeAgentStart: z.literal(true).optional(), operationId, contextKey: sha256, cwd: z.string().min(1).max(8192).optional(), tools: z.array(runtimeToolSchema.omit({ reference: true }).extend({ name: toolName })).max(2000),
}).strict().refine(run => !Object.hasOwn(run.providerOptions ?? {}, "chronaRestrictedDelegation") &&
  !Object.hasOwn(run.providerOptions ?? {}, "chronaRestrictedParentRunId") &&
  !Object.hasOwn(run.providerOptions ?? {}, "chronaRestrictedRoot"), "Restricted launches require the restricted conversation endpoint");
export const remoteStart = z.object({ digest: sha256, run: remoteRun }).strict();
export const restrictedConversation = z.strictObject({
  version: z.literal(1), piVersion: z.string().regex(/^1\.\d+\.\d+$/).max(32), binding: z.uuid(),
});
export const restrictedRun = remoteRun.safeExtend({
  sessionId: z.null(), deadline: z.iso.datetime({ offset: true }), images: z.never().optional(),
  providerOptions: z.strictObject({ model: z.string().min(1).max(500).optional(),
    thinking: z.enum(["off", "minimal", "low", "medium", "high", "xhigh", "max"]).optional() }).optional(),
});
export const restrictedLaunch = z.union([
  restrictedConversation.extend({ parentOperationId: operationId }),
  restrictedConversation.extend({ projectRoot: z.string().min(1).max(8192) }),
]);
export const restrictedStart = z.strictObject({ digest: sha256, run: restrictedRun, restriction: restrictedLaunch });
const directoryPolicy = z.strictObject({ mode: z.enum(["unrestricted", "restricted"]), allowedRoots: z.array(z.string()) });
export const remoteHealth = runtimeHealthSchema.extend({
  beforeAgentStart: z.literal(true).optional(),
  templateVersion: z.literal(1).optional(),
  commandsVersion: z.literal(1).optional(),
  sessionVersion: z.literal(1).optional(),
  workspaceVersion: z.literal(1).optional(),
  hostname: z.string().min(1), platform: z.string().min(1), workspaceRoot: z.string().min(1),
  drivers: z.array(z.strictObject({ driver: z.string(), label: z.string(), available: z.boolean(),
    capabilities: z.strictObject({ conversation: z.boolean(), completion: z.boolean(), native: z.boolean(), images: z.boolean(), interactions: z.boolean(), resume: z.boolean(), liveTranscript: z.literal(true).optional() }),
    workspaceRoot: z.string(), directoryPolicy })).optional(),
}).strict();
export const remoteEnvironment = z.strictObject({
  hostname: z.string(), platform: z.string(), homeDir: z.string(), defaultCwd: z.string(),
  directoryPolicy,
});
export const MAX_FILE_CHUNK_BYTES = 32_768;
export const fileReadArgs = z.strictObject({
  path: z.string().min(1).max(4096), baseDir: z.string().min(1).max(4096).optional(),
  offset: z.number().int().min(0).max(1024 ** 3).default(0),
  maxBytes: z.number().int().min(1).max(MAX_FILE_CHUNK_BYTES).default(MAX_FILE_CHUNK_BYTES),
  encoding: z.enum(["auto", "base64"]).default("auto"),
  revision: z.string().max(160).optional(),
});
export const fileReadResult = z.strictObject({
  resolvedPath: z.string(), name: z.string(), size: z.number().int().nonnegative(), mtime: z.string(), revision: z.string(),
  kind: z.enum(["text", "image", "binary", "empty"]), mime: z.string(), encoding: z.enum(["utf8", "base64", "none"]),
  offset: z.number().int().nonnegative(), bytesRead: z.number().int().nonnegative(),
  nextOffset: z.number().int().nonnegative().nullable(), eof: z.boolean(), chunk: z.string().optional(),
});
export type FileReadArgs = z.infer<typeof fileReadArgs>;
export type FileReadResult = z.infer<typeof fileReadResult>;
export const directoryArgs = z.strictObject({ path: z.string().min(1).max(8192).optional(), includeHidden: z.boolean().optional() });
export const directoryListing = z.strictObject({
  currentPath: z.string(), parentPath: z.string().nullable(),
  roots: z.array(z.strictObject({ label: z.string(), path: z.string() })),
  entries: z.array(z.strictObject({ name: z.string(), path: z.string(), isGitRepo: z.boolean() })).max(200),
  truncated: z.boolean(),
});
export const remoteOutcome = runtimeOutcomeSchema.strict();
export const transcriptItem = runtimeTranscriptSchema.element;
export const remoteEvent = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal('session'), value: sessionEventSchema }),
  z.object({ kind: z.literal("transcript_item"), item: transcriptItem }).strict(),
  z.object({ kind: z.literal("live_partial"), text: z.string(), thinking: z.literal(true).optional() }).strict(),
  z.object({ kind: z.literal("live_tool"), callId: z.string().min(1).max(200),
    draft: z.strictObject({ tool: z.string().max(100), at: z.string().max(50), args: z.string().max(2048),
      argumentChars: z.number().int().nonnegative(), toolPhase: z.enum(['generating', 'ready', 'executing']) }).optional(),
    output: z.string().max(24_000).optional(),
    subagents: z.array(subagentProjectionSchema).max(300).optional() }).strict(),
  z.object({ kind: z.literal("tool_call"), callId, name: toolName, args: z.record(z.string(), z.json()), key: z.string().min(1).max(200), timeoutSeconds: z.number().int().min(1).max(86_430).optional() }).strict(),
  z.object({ kind: z.literal("before_agent_start"), callId }).strict(),
  z.object({ kind: z.literal("settled"), outcome: remoteOutcome }).strict(),
]);
export const sequence = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
export const eventFrame = z.object({ seq: sequence.positive(), event: remoteEvent }).strict();
export const remoteStatus = z.object({ operationId, outcome: remoteOutcome.nullable(), failure: z.boolean() }).strict();
export const injectInput = z.object({ message: z.string().min(1).max(2 * 1024 * 1024) }).strict();
const toolReply = z.union([z.object({ output: z.json() }).strict(), z.object({ error: z.string().max(2000) }).strict()]);
export const toolResultInput = z.object({ callId, result: toolReply }).strict();
