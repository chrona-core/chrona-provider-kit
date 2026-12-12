import { createHash } from "node:crypto";
import { open } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { z } from "zod";
import { clipSubagentProjection, type ProviderTranscriptItem, type SubagentProjection, type SubagentStepSummary } from "../../../../internal/contracts/src/steward/index";
import { transcriptRedactor, PI_TRANSCRIPT_MAX_BYTES } from "./transcript-redaction";

const identity = z.string().min(1).max(128);
const count = z.number().int().nonnegative().safe();
const model = z.string().min(1).max(500);
const timestamp = z.iso.datetime({ offset: true }).max(64);
const task = z.object({ agent: z.string().trim().min(1), task: z.string(), model: model.optional() });
const dispatch = task.partial().extend({
  action: z.unknown().optional(), workflow: z.unknown().optional(), chain: z.unknown().optional(),
  tasks: z.array(task).min(1).max(300).optional(),
});
const activity = z.object({ currentTool: z.string().optional(), toolCount: count.optional() });
const progress = activity.extend({
  index: count, agent: task.shape.agent, model: model.optional(),
  status: z.enum(["pending", "running", "completed", "failed", "detached"]),
  progressText: z.string().optional(), error: z.string().optional(), recentOutput: z.array(z.string()).optional(),
  recentTools: z.array(z.object({ tool: z.string(), args: z.string(), endMs: z.number().int() })).optional(),
});
const childResult = z.object({
  index: count, agent: task.shape.agent, workflowKey: identity.optional(), model: model.optional(), exitCode: z.number().int(),
  detached: z.boolean().optional(), interrupted: z.boolean().optional(), stopped: z.boolean().optional(),
  error: z.string().optional(), finalOutput: z.string().optional(), progress: progress.optional(),
  toolCalls: z.array(z.object({ text: z.string() })).optional(),
});
// pi-subagents 0.90.0 publishes structured `tasks` as workflows, too.
const workflowChild = z.object({
  childId: identity, agent: task.shape.agent.optional(), model: model.optional(), activity: activity.optional(),
  state: z.enum(["pending", "running", "completed", "failed", "paused", "stopped", "rejected", "detached"]),
});
const asyncReceipt = z.object({ mode: z.enum(["single", "workflow"]), asyncId: identity });
const details = z.discriminatedUnion("mode", [
  z.object({ mode: z.literal("single"), results: z.array(childResult).max(1), progress: z.array(progress).max(1).optional(), asyncId: z.string().nullish() }),
  z.object({ mode: z.literal("workflow"), results: z.array(childResult).max(300), asyncId: z.string().nullish(),
    workflowChildren: z.object({ version: z.literal(1), parentToolCallId: identity, children: z.array(workflowChild).max(300) }),
  }),
]);
const completionNotice = z.object({
  customType: z.literal("subagent-notify"), content: z.string(),
  details: z.object({ runs: z.array(z.object({
    agent: task.shape.agent, runId: identity.optional(), id: identity.optional(),
    status: z.enum(["completed", "failed", "paused", "stopped"]),
    source: z.string().optional(), taskInfo: z.string().optional(), scheduleOrigin: z.unknown().optional(),
  }).nullable()).max(300) }),
});
const rpcResult = z.object({ content: z.array(z.object({ type: z.string(), text: z.string().optional() })), details: z.unknown().optional() });
const persistedResult = z.object({ type: z.literal("message"), message: z.object({
  role: z.literal("toolResult"), toolName: z.literal("subagent"), toolCallId: identity, details: z.unknown().optional(),
}) });
const rpcCall = { toolCallId: identity, toolName: z.literal("subagent") };
const rpcEvent = z.discriminatedUnion("type", [
  z.object({ type: z.literal("tool_execution_start"), ...rpcCall, args: z.unknown() }),
  z.object({ type: z.literal("tool_execution_update"), ...rpcCall, partialResult: rpcResult }),
  z.object({ type: z.literal("tool_execution_end"), ...rpcCall, result: rpcResult, isError: z.boolean() }),
]);

type Call = Extract<ProviderTranscriptItem, { kind: "tool" | "result" }>;
type Result = Extract<Call, { kind: "result" }>;
type Redact = ReturnType<typeof displayRedactor>;
type Child = z.infer<typeof childResult>;
type Status = SubagentProjection["status"];

function displayRedactor() {
  const redact = transcriptRedactor();
  return (value: string) => redact(stripVTControlCharacters(value), Number.MAX_SAFE_INTEGER);
}

function base(callId: string, agent: string, status: Status, redact: Redact, workflowKey?: string): SubagentProjection {
  // Workflow children do not have transcript calls. Use the stable child key
  // advertised by the extension, scoped to this parent Pi call.
  const id = workflowKey === undefined ? callId : `pi-subagent:${createHash("sha256").update(JSON.stringify([callId, workflowKey])).digest("hex")}`;
  return { version: 1, id, ...(workflowKey === undefined ? {} : { batchId: callId }), title: redact(agent).trim() || "Subagent",
    execution: "provider", runtimeLabel: "Pi", depth: 1, status };
}

function dispatchProjections(callId: string, args: unknown, status: "queued" | "running", redact: Redact) {
  const parsed = dispatch.safeParse(args);
  if (!parsed.success) return [];
  const input = parsed.data;
  if (input.action != null && input.action !== "null" || input.chain != null ||
    input.workflow === true || typeof input.workflow === "string" && !["null", "false"].includes(input.workflow)) return [];
  const children = input.tasks ?? (input.agent && input.task !== undefined ? [{ agent: input.agent, task: input.task, model: input.model }] : []);
  return children.map((child, index) => clipSubagentProjection({
    ...base(callId, child.agent, input.tasks ? "queued" : status, redact, input.tasks ? `task-${index + 1}` : undefined),
    prompt: redact(child.task), model: redactModel(child.model, redact),
  }));
}

function redactModel(value: string | undefined, redact: Redact) {
  const parsed = model.safeParse(value && redact(value));
  return parsed.success ? parsed.data : undefined;
}

function statusFromProgress(status: z.infer<typeof workflowChild>["state"]): Status {
  switch (status) {
    case "pending": return "queued";
    case "paused": return "waiting";
    case "detached": return "running";
    case "stopped": return "cancelled";
    case "rejected": return "failed";
    default: return status;
  }
}

export function piSubagentCompletions(raw: unknown, at: string, recordId: string, redact: Redact): Result[] {
  const parsed = completionNotice.safeParse(raw);
  if (!parsed.success) return [];
  const { content, details: { runs } } = parsed.data;
  // Correlate using structured details. The extension supplies output previews only in the notice body.
  const lines = stripVTControlCharacters(content).split(/\r?\n/);
  const grouped = lines[0]?.startsWith("Background tasks completed (");
  const headings = runs.map((run, index) => run ? `${index + 1}. ${run.agent}${run.taskInfo ?? ""}` : undefined);
  let nextHeading = 2;
  const positions = grouped ? headings.map(heading => {
    const position = heading === undefined ? -1 : lines.findIndex((line, i) => i >= nextHeading && (line === heading || line.startsWith(`${heading} — scheduled run from `)));
    if (position >= 0) nextHeading = position + 1;
    return position;
  }) : [];
  const endedAt = timestamp.safeParse(at).data;
  return runs.flatMap((run, index) => {
    const id = run?.runId ?? run?.id;
    if (!id || !run || run.source === "foreground" || run.scheduleOrigin !== undefined) return [];
    const status = statusFromProgress(run.status);
    const start = grouped ? positions[index] : runs.length === 1 && lines[0]?.startsWith("Background task ") ? 0 : -1;
    const end = grouped ? positions.slice(index + 1).find(position => position >= 0) : undefined;
    const body = start < 0 ? [] : lines.slice(start + 1, end).filter((line, i) => i !== 0 || !line.startsWith("Workflow receipt: "));
    const footer = body.findIndex(line => /^(?:Retention-managed async directory|Workflow run|Child runs|Child outputs|Reconciled detached child|Parallel handoff|Session(?: file| share error)?|Watchdog blockers|Parent action):/.test(line));
    const summary = redact(body.slice(0, footer < 0 ? undefined : footer).join("\n").trim());
    const error = status === "failed" ? /^Error(?: \([^\n]+\))?: (.+)/.exec(summary)?.[1] : undefined;
    const subagent = clipSubagentProjection({ ...base(id, run.agent, status, redact), summary, error, endedAt: status === "waiting" ? undefined : endedAt });
    return [{ id: `${recordId}:${index}`, at, kind: "result", tool: "subagent", callId: id, subagent,
      text: subagent.summary ?? "", error: status === "failed" || status === "cancelled" }];
  });
}

function resultStatus(row: Child): Status {
  if (row.detached) return "running";
  if (row.stopped || row.interrupted) return "cancelled";
  return row.exitCode === 0 ? "completed" : "failed";
}

function resultSteps(row: Child | undefined, latest: z.infer<typeof progress> | undefined, redact: Redact) {
  const recent = latest?.recentTools;
  const steps: SubagentStepSummary[] = recent?.length ? recent.slice(-30).map(tool => {
    const name = redact(tool.tool).slice(0, 200);
    const time = new Date(tool.endMs);
    const at = Number.isFinite(time.getTime()) ? timestamp.safeParse(time.toISOString()) : undefined;
    return { kind: "tool", ...(name ? { tool: name } : {}), argsSummary: redact(tool.args), ...(at?.success ? { at: at.data } : {}) };
  }) : (row?.toolCalls ?? []).slice(-30).map(tool => ({ kind: "tool", text: redact(tool.text) }));
  const stepCount = latest?.toolCount ?? recent?.length ?? row?.toolCalls?.length;
  return { ...(steps.length ? { steps } : {}), ...(stepCount === undefined ? {} : { stepCount: Math.max(stepCount, steps.length) }) };
}

function singleResultFallback(text: string) {
  // These receipt lines are added by pi-subagents outside the child's output.
  return text
    .replace(/^Run fan-out: \d+\/\d+ used, \d+ remaining\r?\n/, "")
    .replace(/\r?\nMission: \S+ \([^\r\n]+\)\s*$/, "")
    .replace(/\r?\nFull output: [^\r\n]+\. Read it if needed\.\s*$/, "")
    .trim();
}

type AsyncReceipt = z.infer<typeof asyncReceipt>;

function resultProjections(callId: string, raw: unknown, redact: Redact, text: string, terminal: boolean, at?: string,
  initial: SubagentProjection[] = [], receipt?: AsyncReceipt) {
  if (receipt) {
    const { mode, asyncId } = receipt;
    const title = mode === "workflow" ? "Workflow" : /^Async: (.+?) \[/m.exec(text)?.[1] ?? "Subagent";
    const launch = initial.length === 1 && !initial[0].batchId ? initial[0] : undefined;
    return [clipSubagentProjection({ ...base(asyncId, launch?.title ?? title, "running", redact), prompt: launch?.prompt,
      model: launch?.model, startedAt: timestamp.safeParse(at).data })];
  }
  const parsed = details.safeParse(raw);
  if (!parsed.success || typeof parsed.data.asyncId === "string") return [];
  const data = parsed.data;
  const ended = timestamp.safeParse(at);
  const endedAt = (status: Status) => terminal && ended.success && ["completed", "failed", "cancelled"].includes(status) ? ended.data : undefined;
  if (data.mode === "single") {
    const row = data.results[0], latest = data.progress?.[0] ?? row?.progress, agent = row?.agent ?? latest?.agent;
    if (!agent || (row?.index ?? latest?.index) !== 0) return [];
    const status = terminal && row ? resultStatus(row) : statusFromProgress(latest?.status ?? "running");
    const error = row?.error || latest?.error;
    return [clipSubagentProjection({ ...base(callId, agent, status, redact), ...resultSteps(row, latest, redact),
      model: redactModel(latest?.model ?? row?.model, redact), summary: redact(row?.finalOutput || latest?.progressText || latest?.recentOutput?.at(-1) || latest?.currentTool || singleResultFallback(text)),
      ...(error ? { error: redact(error) } : {}), endedAt: endedAt(status),
    })];
  }
  if (data.workflowChildren.parentToolCallId !== callId) return [];
  const results = new Map(data.results.map(row => [row.workflowKey, row]));
  const children = new Map(data.workflowChildren.children.map(child => [child.childId, child]));
  return [...children.values()].map(child => {
    const row = results.get(child.childId), status = statusFromProgress(child.state);
    const summary = row?.finalOutput || row?.progress?.progressText || row?.progress?.recentOutput?.at(-1) || child.activity?.currentTool;
    const trace = resultSteps(row, row?.progress, redact);
    const toolCount = child.activity?.toolCount;
    return clipSubagentProjection({ ...base(callId, child.agent ?? row?.agent ?? child.childId, status, redact, child.childId),
      ...trace, ...(toolCount !== undefined ? { stepCount: Math.max(toolCount, trace.stepCount ?? 0) } : {}),
      model: redactModel(child.model ?? row?.model, redact), ...(summary ? { summary: redact(summary) } : {}),
      ...(row?.error ? { error: redact(row.error) } : {}), endedAt: endedAt(status),
    });
  });
}

function withDispatch(current: SubagentProjection, initial: SubagentProjection[] = []): SubagentProjection {
  const previous = initial.find(item => item.id === current.id);
  return previous ? clipSubagentProjection({ ...current, prompt: previous.prompt ?? current.prompt, model: current.model ?? previous.model }) : current;
}

export function createPiToolProgress() {
  const redact = displayRedactor();
  const output = new Map<string, string>();
  const subagents = createPiSubagentProgress();
  return {
    read: subagents.read,
    output(callId: string) { return output.get(callId); },
    receive(raw: Record<string, unknown>) {
      if (raw.parentToolCallId !== undefined || !identity.safeParse(raw.toolCallId).success) return;
      const callId = raw.toolCallId as string;
      subagents.receive(raw);
      if (raw.type === "tool_execution_end") { output.delete(callId); return callId; }
      if (raw.type !== "tool_execution_update") return raw.type === "tool_execution_start" ? callId : undefined;
      const result = rpcResult.safeParse(raw.partialResult);
      if (result.success) {
        const text = result.data.content.filter(block => block.type === "text").map(block => block.text ?? "").join("\n");
        output.delete(callId);
        if (text) output.set(callId, redact(text).slice(0, 24_000));
        if (output.size > 32) output.delete(output.keys().next().value!);
      }
      return callId;
    },
  };
}

function createPiSubagentProgress() {
  const redact = displayRedactor();
  const calls = new Map<string, { projections: SubagentProjection[]; bytes: number }>();
  let retainedBytes = 0;
  return {
    read(callId: string) { return calls.get(callId)?.projections; },
    receive(raw: Record<string, unknown>) {
      if (raw.toolName !== "subagent" || raw.parentToolCallId !== undefined) return;
      const event = rpcEvent.safeParse(raw);
      if (!event.success) return;
      const record = event.data, { toolCallId } = record;
      const existing = calls.get(toolCallId);
      const previous = existing?.projections ?? [];
      let projections: SubagentProjection[];
      if (record.type === "tool_execution_start") {
        projections = dispatchProjections(toolCallId, record.args, "running", redact);
      } else {
        const terminal = record.type === "tool_execution_end";
        const result = terminal ? record.result : record.partialResult;
        const failed = terminal && record.isError;
        const text = result.content.filter(block => block.type === "text").map(block => block.text ?? "").join("\n");
        const receipt = asyncReceipt.safeParse(result.details).data;
        const next = failed && receipt ? [] : resultProjections(toolCallId, result.details, redact, text, terminal, undefined, previous, receipt);
        if (failed && !next.length && previous.length === 1 && !previous[0].batchId) {
          projections = [clipSubagentProjection({ ...previous[0], status: "failed", error: redact(text) })];
        } else if (terminal && receipt && next.length) {
          projections = next;
        } else if (!terminal || next.length) {
          const updates = new Map(next.map(child => [child.id, withDispatch(child, previous)]));
          projections = previous.map(child => updates.get(child.id) ?? child);
          projections.push(...[...updates.values()].filter(child => !previous.some(item => child.id === item.id)));
        } else {
          // Pi strips metadata from a tool rejection. Keep the observed child
          // states on the live call while its ordinary error result is visible.
          projections = failed ? previous : [];
        }
      }
      calls.delete(toolCallId);
      retainedBytes -= existing?.bytes ?? 0;
      const bytes = Buffer.byteLength(JSON.stringify(projections));
      if (!projections.length || bytes > PI_TRANSCRIPT_MAX_BYTES) return;
      calls.set(toolCallId, { projections, bytes });
      retainedBytes += bytes;
      while (retainedBytes > PI_TRANSCRIPT_MAX_BYTES) {
        const [oldest, entry] = calls.entries().next().value!;
        retainedBytes -= entry.bytes;
        calls.delete(oldest);
      }
    },
  };
}

type Live = Pick<ReturnType<typeof createPiToolProgress>, 'read' | 'output'>;

function readResultDetails(sessionDir: string) {
  let remaining = 1024 * 1024;
  return async (item: Result): Promise<unknown> => {
    // Reuse the shared scanner's source offset and its cursor/gap behavior.
    // Plugin-provided child paths are irrelevant to this lookup.
    const address = item.id?.match(/^(.+\.jsonl):(\d+):0$/s);
    if (!address || !remaining) return;
    const path = resolve(sessionDir, address[1]), offset = Number(address[2]);
    const fromRoot = relative(sessionDir, path);
    if (isAbsolute(fromRoot) || fromRoot.startsWith(`..${sep}`) || !Number.isSafeInteger(offset)) return;
    try {
      const file = await open(path, "r");
      try {
        const chunks: Buffer[] = [];
        let position = offset;
        while (remaining > 0) {
          const buffer = Buffer.allocUnsafe(Math.min(4096, remaining));
          const { bytesRead } = await file.read(buffer, 0, buffer.length, position);
          const newline = buffer.subarray(0, bytesRead).indexOf(10), length = newline < 0 ? bytesRead : newline;
          remaining -= length + (newline < 0 ? 0 : 1);
          chunks.push(buffer.subarray(0, length));
          if (newline >= 0 || bytesRead < buffer.length) {
            const parsed = persistedResult.safeParse(JSON.parse(Buffer.concat(chunks).toString("utf8")));
            if (parsed.success && parsed.data.message.toolCallId === item.callId) return parsed.data.message.details;
            return;
          }
          position += bytesRead;
        }
      } finally { await file.close(); }
    } catch (error) {
      console.error(JSON.stringify({ component: "pi-transcript", event: "subagent_details_unavailable", error: error instanceof Error ? error.name : "UnknownError" }));
    }
  };
}

export function attachPiSubagents(item: Call, projections: SubagentProjection[]): ProviderTranscriptItem[] {
  if (!projections.length) return [item];
  if (!projections[0].batchId) return [{ ...item, subagent: projections[0] }];
  return projections.map(subagent => ({ ...item, subagent, callId: subagent.id, id: `${item.id ?? item.callId}:${subagent.id}`,
    ...(item.kind === "tool" ? { args: JSON.stringify({ agent: subagent.title, ...(subagent.prompt ? { task: subagent.prompt } : {}) }) } : {
      text: subagent.summary ?? subagent.error ?? "", error: subagent.status === "failed" || subagent.status === "cancelled",
    }),
  }));
}

export async function projectPiSubagents(items: ProviderTranscriptItem[], input: { sessionDir: string; limit: number; envelopeBytes?: number; live?: Live }): Promise<ProviderTranscriptItem[]> {
  const { sessionDir, limit, envelopeBytes, live } = input;
  if (!live && !items.some(item => (item.kind === "tool" || item.kind === "result") && item.tool === "subagent")) return items;
  const redact = displayRedactor(), readDetails = readResultDetails(sessionDir);
  const calls = new Map<string, SubagentProjection[]>(), results = new Map<Result, SubagentProjection[]>();
  const completions = new Map(items.flatMap(item => item.kind === "result" && item.subagent && item.callId === item.subagent.id ? [[item.subagent.id, item.subagent] as const] : []));
  const settled = new Map<string, SubagentProjection[]>();
  for (const item of items) {
    if (item.kind !== "tool" || item.tool !== "subagent" || !item.callId || !identity.safeParse(item.callId).success) continue;
    let args: unknown;
    try { args = JSON.parse(item.args); }
    catch { continue; } // The shared reader may have redacted non-JSON arguments.
    calls.set(item.callId, dispatchProjections(item.callId, args, "queued", redact));
  }
  for (const item of items.toReversed()) {
    if (item.kind !== "result" || item.tool !== "subagent" || !item.callId || !identity.safeParse(item.callId).success) continue;
    if (item.subagent) continue;
    const metadata = await readDetails(item), initial = calls.get(item.callId) ?? [];
    const receipt = asyncReceipt.safeParse(metadata).data;
    let children = item.error && receipt ? [] : resultProjections(item.callId, metadata, redact, item.text, true, item.at, initial, receipt);
    if (item.error && !children.length && initial.length === 1 && !initial[0].batchId) {
      const ended = timestamp.safeParse(item.at);
      const current = live?.read(item.callId)?.[0] ?? initial[0];
      children = [clipSubagentProjection({ ...current, status: "failed", error: redact(item.text), endedAt: ended.success ? ended.data : undefined })];
    }
    children = children.map(child => withDispatch(child, initial));
    if (!item.error && receipt && children.length) {
      const launch = children[0];
      const completion = completions.get(receipt.asyncId);
      if (completion) children = [mergePiSubagentCompletion(launch, completion)];
    }
    if (children.length) results.set(item, children);
    if (!settled.has(item.callId)) settled.set(item.callId, children);
  }
  const projected: { rows: ProviderTranscriptItem[]; bytes: number }[] = [];
  let usedItems = items.length, bytes = Buffer.byteLength(JSON.stringify(items)) + (envelopeBytes ?? 0);
  const launches = new Map([...results.values()].flatMap(children => children.map(child => [child.id, child] as const)));
  for (const item of items) {
    const originalBytes = Buffer.byteLength(JSON.stringify(item)) + 1;
    let rows = [item], rowBytes = originalBytes;
    if ((item.kind === "tool" || item.kind === "result") && item.callId) {
      const launch = item.kind === "result" && item.subagent && launches.get(item.subagent.id);
      const children = launch && item.subagent ? [mergePiSubagentCompletion(launch, item.subagent)] : item.tool === "subagent" && !item.subagent ?
        (item.kind === "result" ? results.get(item) : resultsForCall(item.callId, settled, live, calls)) : undefined;
      const output = item.kind === "tool" && !children?.length ? live?.output(item.callId) : undefined;
      if (children?.length || output) {
        const candidate = children?.length ? attachPiSubagents(item, children) : [{ ...item, output }];
        const candidateBytes = Buffer.byteLength(JSON.stringify(candidate)) - 1;
        // A page must retain its source rows and cursor. The tail can make room
        // for recent projections by omitting earlier whole source rows.
        const fits = envelopeBytes === undefined ? candidate.length <= limit && candidateBytes < PI_TRANSCRIPT_MAX_BYTES :
          usedItems + candidate.length - 1 <= limit && bytes + candidateBytes - originalBytes <= PI_TRANSCRIPT_MAX_BYTES;
        if (fits) { rows = candidate; rowBytes = candidateBytes; }
      }
    }
    usedItems += rows.length - 1;
    bytes += rowBytes - originalBytes;
    projected.push({ rows, bytes: rowBytes });
  }
  if (usedItems <= limit && bytes <= PI_TRANSCRIPT_MAX_BYTES) return projected.flatMap(entry => entry.rows);
  const gap: ProviderTranscriptItem = { id: "pi:transcript-tail-truncated", kind: "text", at: "", text: "[Pi transcript gap] Earlier items omitted from this bounded tail. Request page:true and follow nextCursor for forward pages." };
  let first = 0;
  while (usedItems > limit || bytes > PI_TRANSCRIPT_MAX_BYTES) {
    usedItems -= projected[first].rows.length;
    bytes -= projected[first++].bytes;
  }
  const tail = projected.slice(first).flatMap(entry => entry.rows);
  return first > 0 && usedItems < limit && bytes + Buffer.byteLength(JSON.stringify(gap)) + 1 <= PI_TRANSCRIPT_MAX_BYTES ? [gap, ...tail] : tail;
}

export function mergePiSubagentCompletion(launch: SubagentProjection, completion: SubagentProjection): SubagentProjection {
  return clipSubagentProjection({ ...launch, ...completion, title: launch.title === "Subagent" ? completion.title : launch.title,
    prompt: launch.prompt, model: launch.model, startedAt: launch.startedAt });
}

function resultsForCall(callId: string, settled: Map<string, SubagentProjection[]>, live: Live | undefined, calls: Map<string, SubagentProjection[]>) {
  const terminal = settled.get(callId);
  if (terminal?.length) return terminal;
  const initial = calls.get(callId);
  const current = live?.read(callId);
  if (current?.length === 1 && !current[0].batchId && initial?.length === 1 && !initial[0].batchId) {
    return [clipSubagentProjection({ ...current[0], prompt: initial[0].prompt ?? current[0].prompt, model: current[0].model ?? initial[0].model })];
  }
  return current ?? terminal ?? initial;
}
