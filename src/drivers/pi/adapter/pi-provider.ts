import { previewTemplate } from './pi-template';
import { createOutput } from "../../../shell/output";
import { commandDirectory, type ProviderCommandsV1 } from "../../../shell/commands";
import { resolve } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { providerText } from "../../../../internal/domain/src/steward/provider";
import { redactSensitiveText } from "../../../../internal/logging/src/redaction";
import { PiEvents } from "./pi-events";
import { PiRawRecords, nativeError, nativeRequest, nativeResponse, piRunInput, promptCommands } from "./pi-native";
import { findPiSessionFile, validatePiSessionResume } from "./pi-session-resume";
import { lastCompactedMessage, piTranscript, PI_TRANSCRIPT_MAX_BYTES } from "./pi-transcript";
import { type SessionEvent, runtimeToolCallSchema, type ProviderAdapter, type ProviderRunInput, type ProviderTranscriptItem } from "../../../../internal/contracts/src/steward/index";
import { createLoopbackChannel, type LoopbackChannel } from "@chrona-org/sdk/transport";
import { createPiCompletion } from "./pi-completion";
import { launchPiProcess, type PiProcess } from "./pi-process";
import { supportsLivePiTools } from "./pi-resources";
import { formatDeferredToolPrompt } from "../../../shell/tool-discovery";
import { inspectPiLaunch, piArguments, piEnvironment, piLaunchConfig, piRevision, profileOverlaps, type PiLaunchConfig, type PiProviderOptions } from "./pi-launch";
export const piSessionCommands = [{ name: 'compact', source: 'builtin' }] as const;
export type { PiProviderOptions } from "./pi-launch";

type Result = Awaited<ReturnType<ProviderAdapter["start"]>["done"]>;
type RecordValue = Record<string, unknown>;
type Session = {
  child: PiProcess;
  tools?: LoopbackChannel;
  poolKey?: string;
  key: string;
  launchRunId: string;
  parkedRunId?: string;
  idleTimer?: ReturnType<typeof setTimeout>;
  stopping?: boolean;
  resources?: RecordValue;
  stats?: RecordValue;
  owner?: PiRun;
};
type Sessions = Map<string, Session>;
const PARKED_SESSION_MS = 120_000;
const sessionKey = (directory: string, id: string) => JSON.stringify([resolve(directory), id]);
function discard(session: Session) {
  clearTimeout(session.idleTimer);
  session.stopping = true;
  session.child.kill("SIGKILL");
}
const object = (value: unknown): RecordValue => value !== null && typeof value === "object" && !Array.isArray(value) ? value as RecordValue : {};
const liveReplies = new Map<string, { owner: object; item: ProviderTranscriptItem }>();
type Tool = Extract<ProviderTranscriptItem, { kind: 'tool' }>;
const liveTools = new Map<string, { owner: object; calls: Map<number, { item: Tool; prefix: string }> }>();
export function readPiLiveTools(input: { sessionDir: string; runId?: string }) {
  const live = liveTools.get(input.sessionDir);
  return live ? [...live.calls.values()].flatMap(({ item }) => item.id === input.runId ? [item] : []) : [];
}

// Only project a bounded first field. Stop code at strings, comments or sensitive names.
function preview(tool: string, prefix: string, secrets: string[]) {
  const field = tool === 'codemode' ? 'code' : tool === 'bash' ? 'command' : ['read', 'write', 'edit', 'ls', 'find', 'grep'].includes(tool) ? 'path' : null;
  if (!field) return '{}';
  const match = /^\s*\{\s*"(command|path|code)"\s*:\s*"([^"\\\r\n]*)/.exec(prefix);
  if (!match || match[1] !== field) return '{}';
  const value = field === 'command' ? match[2]!.match(/^[\w.-]+/)?.[0]
    : field === 'code' ? match[2]!.split(/['`/]|password|api[_-]?key|token|secret|bearer|sk-/i, 1)[0] : match[2];
  if (!value || secrets.some(secret => secret && value.includes(secret))) return '{}';
  for (const secret of secrets) {
    for (let n = Math.min(value.length, secret.length - 1); n > 0; n--) if (value.endsWith(secret.slice(0, n))) return '{}';
  }
  return JSON.stringify({ [field]: providerText(value, secrets, 256) });
}

export function readPiLiveReply(input: { sessionDir: string; runId?: string }) {
  const reply = liveReplies.get(input.sessionDir);
  return reply && reply.item.id === input.runId ? reply.item : undefined;
}

export async function readPiTranscript(input: { sessionDir: string; limit: number; runId?: string }) {
  const history = await piTranscript(input);
  const reply = readPiLiveReply(input);
  const calls = readPiLiveTools(input);
  if (!reply && !calls.length) return history;
  const pending = new Map(calls.map(item => [item.callId, item]));
  const items = history.map(item => {
    if (item.kind !== 'tool' && item.kind !== 'result') return item;
    const call = pending.get(item.callId);
    pending.delete(item.callId);
    return call && item.kind === 'tool' && !item.toolPhase ? { ...item, toolPhase: call.toolPhase } : item;
  });
  if (reply) items.push(reply);
  items.push(...pending.values());
  let bytes = Buffer.byteLength(JSON.stringify(items));
  while (items.length && (items.length > input.limit || bytes > PI_TRANSCRIPT_MAX_BYTES)) {
    bytes -= Buffer.byteLength(JSON.stringify(items.shift())) + 1;
  }
  return items;
}

const imagesFor = (images: ProviderRunInput["images"]) => images?.map(image => ({ type: "image", data: image.base64, mimeType: image.mime }));
function nativeIdle(state: RecordValue) {
  return state.isStreaming === false && state.isCompacting !== true && state.pendingMessageCount === 0;
}
function bounded<T>(request: Promise<T>, ms = 250): Promise<T> {
  return new Promise((resolveRequest, reject) => {
    const timer = setTimeout(() => reject(new Error("Pi control request timed out")), ms);
    void request.then(value => { clearTimeout(timer); resolveRequest(value); }, error => { clearTimeout(timer); reject(error); });
  });
}

/** Incremental JSONL framing, including split UTF-8 chunks decoded by the stream. */
function rpcLines(receive: (value: unknown) => void, fail: (message: string) => void) {
  let buffer = "";
  return (chunk: string) => {
    buffer += chunk;
    let newline: number;
    while ((newline = buffer.indexOf("\n")) !== -1) {
      const line = buffer.slice(0, newline).replace(/\r$/, ""); buffer = buffer.slice(newline + 1);
      if (!line.trim()) continue;
      try { receive(JSON.parse(line)); } catch { fail("Malformed Pi RPC JSON"); break; }
    }
  };
}
function messageError(message: RecordValue): string | null {
  if (message.role === "assistant" && (message.stopReason === "error" || message.stopReason === "aborted")) {
    return typeof message.errorMessage === "string" ? message.errorMessage : "Pi model failed";
  }
  return null;
}

/** Owns RPC and completion state for one Run while it leases a Pi session. */
class PiRun {
  private child: PiProcess | undefined;
  private session: Session | undefined;
  private toolChannel: LoopbackChannel | undefined;
  private toolBinding: ReturnType<typeof Promise.withResolvers<void>> | undefined;
  private boundTools: string | null = null;
  private readonly toolCalls = new Set<Promise<void>>();
  private reusable = true;
  private nativeTurnAbort = false;
  private events: PiEvents | undefined;
  private raw: PiRawRecords | undefined;
  private secrets: string[] = [];
  private sessionId: ProviderRunInput["sessionId"];
  private readonly resumeSessionId: ProviderRunInput["sessionId"];
  private sequence = 0;
  private epoch = 0;
  private streaming = false;
  private compaction?: { id: string; reason?: 'threshold' | 'overflow' | 'manual'; started: number };
  private compactionCount = 0;
  private sessionEvents = Promise.resolve();
  private streamError?: string;
  private sessionClosed = false;
  private liveText = "";
  private liveAt = "";
  private liveBlock?: string;
  private sessionSettled = false;
  private awaitingInitialPrompt = true;
  private readonly asyncSubagents = new Map<string, number>();
  private subagentTimer?: ReturnType<typeof setTimeout>;
  private retrying = false;
  private checking = false;
  private nativeInFlight = 0;
  private startup: Promise<void> = Promise.resolve();
  private resourcesReady?: Promise<{ state: RecordValue; commands: ProviderCommandsV1['commands'] }>;
  private templateProfile?: string;
  private commandDirectory?: ProviderCommandsV1;
  private cancellation: Result | null = null;
  private abortRequest?: Promise<RecordValue | undefined>;
  private closing: Result | null = null;
  private settled = false;
  private stderr = "";
  private modelError: string | null = null;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private poll: ReturnType<typeof setTimeout> | undefined;
  private killTimer: ReturnType<typeof setTimeout> | undefined;
  private idle: ReturnType<typeof setTimeout> | undefined;
  private runningTools = 0;
  private complete!: (result: Result) => void;
  private rejectDone!: (error: unknown) => void;
  readonly done = new Promise<Result>((resolveDone, rejectDone) => { this.complete = resolveDone; this.rejectDone = rejectDone; });
  private pending = new Map<string, { type: string; envelope: boolean; resolve(value: RecordValue): void; reject(error: Error): void }>();

  constructor(private input: ProviderRunInput, private idleMs?: number, private nativeTimeoutMs = 30_000, private sessions?: Sessions) {
    this.sessionId = input.sessionId;
    this.resumeSessionId = input.sessionId;
    // macOS needs a live group stop before settlement because it has no durable stop receipt for a parked session.
    if (process.platform === "darwin" || input.providerOptions?.chronaRestrictedDelegation === true) this.reusable = false;
  }
  /** Idle cancellation is opt-in; silent model turns have no implicit Run time limit. */
  private touch(event?: RecordValue) {
    if (event?.type === "tool_execution_start") {
      this.runningTools++;
    }
    if (event?.type === "tool_execution_end") this.runningTools = Math.max(0, this.runningTools - 1);
    clearTimeout(this.idle);
    const idleMs = this.idleMs;
    if (this.inactive() || idleMs === undefined) return;
    this.idle = setTimeout(() => {
      // Long tool runs and open user questions are progress the RPC stream does not show.
      if (this.runningTools > 0 || this.asyncSubagents.size > 0 || this.events?.waiting) { this.touch(); return; }
      void this.abortWith("timed_out", `Pi produced no output for ${Math.round(idleMs / 1000)}s`).catch(() => {});
    }, idleMs);
  }
  private redact(text: string) {
    return providerText(stripVTControlCharacters(text), this.secrets, 1000);
  }
  private failStream(event: string, cause: unknown, prefix = '') {
    const message = cause instanceof Error ? cause.message : typeof cause === 'string' ? cause : '';
    const error = redactSensitiveText(this.redact(message), 1000) || 'Pi event stream is incomplete';
    console.error(JSON.stringify({ component: 'pi', event, error }));
    this.streamError ??= (prefix + error).slice(0, 1000);
  }
  private inactive() { return this.closing !== null || this.settled || this.cancellation !== null; }
  private finalize() {
    if (this.settled) return;
    this.settled = true;
    this.clearLiveTools();
    clearTimeout(this.subagentTimer);
    this.clearLiveReply();
    clearTimeout(this.timer); clearTimeout(this.poll); clearTimeout(this.killTimer); clearTimeout(this.idle);
    for (const request of this.pending.values()) request.reject(new Error("Pi run ended"));
    this.pending.clear();
    const result = this.closing ?? this.cancellation ?? { outcome: "failed" as const, sessionId: this.sessionId, error: this.redact(`Pi exited before completion. ${this.stderr}`) };
    void (async () => {
      await bounded(this.events?.close() ?? Promise.resolve(), 1000).catch(() => {});
      await bounded(this.sessionEvents, 30_000).catch(() =>
        this.failStream('session_delivery_timeout', 'Pi session event delivery timed out'));
      this.sessionClosed = true;
      for (const [name, stream] of [['raw', this.raw], ['output', this.output]] as const) {
        try { await stream?.close(); }
        catch (cause) { this.failStream(`${name}_close_failed`, cause); }
      }
      this.complete(this.streamError ? { ...result, outcome: "failed", error: this.streamError } : result);
    })();
  }
  /** Closure uncertainty must never become fulfilled completion. */
  private unconfirmedClosure(error: unknown) {
    if (this.settled) return;
    this.settled = true;
    clearTimeout(this.subagentTimer);
    this.clearLiveReply();
    this.clearLiveTools();
    void this.toolChannel?.close();
    clearTimeout(this.timer); clearTimeout(this.poll); clearTimeout(this.killTimer); clearTimeout(this.idle);
    this.events?.interrupt();
    for (const request of this.pending.values()) request.reject(new Error("Pi process closure is unconfirmed"));
    this.pending.clear();
    this.rejectDone(error);
  }
  private stop(outcome: Result["outcome"], error: string | null) {
    if (this.closing || this.settled) return;
    outcome = this.cancellation?.outcome ?? outcome;
    error = this.cancellation?.error ?? error;
    this.closing = { outcome, sessionId: this.sessionId, error: error === null ? null : this.redact(`${error}${this.stderr ? `: ${this.stderr}` : ""}`) };
    this.events?.interrupt();
    void this.toolChannel?.close();
    clearTimeout(this.timer); clearTimeout(this.poll); clearTimeout(this.idle);
    if (!this.child) {
      void this.toolChannel?.close();
      this.finalize();
      return;
    }
    this.closeChild();
  }
  private closeChild() {
    this.child!.stdin.end();
    this.killTimer ??= setTimeout(() => this.child?.kill("SIGKILL"), 500);
  }
  private send(type: string, fields: RecordValue = {}, cancelling = false, envelope = false, observation = false): Promise<RecordValue> {
    if (this.closing || this.settled || this.cancellation && !cancelling || !this.child) return Promise.reject(new Error("Pi run is not active"));
    const id = observation ? `inspect:${++this.sequence}` : String(++this.sequence);
    return new Promise((resolveRequest, reject) => {
      this.pending.set(id, { type, envelope, resolve: resolveRequest, reject });
      // Stream writes are ordered; the callback waits for the write to be flushed.
      this.child!.stdin.write(`${JSON.stringify({ ...fields, id, type })}\n`, error => {
        if (error) { this.pending.delete(id); reject(error); this.stop("failed", "Pi stdin failed"); }
      });
    });
  }
  private readyToCheck() { return !this.awaitingInitialPrompt && this.sessionSettled && !this.retrying && this.asyncSubagents.size === 0; }
  private isIdle(version: number, state: RecordValue) {
    return version === this.epoch && !this.streaming && !this.events?.waiting && nativeIdle(state) &&
      ![...this.pending.keys()].some(id => !id.startsWith("inspect:")) && this.nativeInFlight === 0;
  }
  private isComplete(version: number, state: RecordValue) {
    return this.readyToCheck() && this.isIdle(version, state);
  }
  private async checkEnd() {
    if (this.inactive() || !this.readyToCheck() || this.checking) return;
    this.checking = true;
    const version = this.epoch;
    try {
      const state = await this.send("get_state");
      if (typeof state.sessionId === "string" && this.sessionId !== null && state.sessionId !== this.sessionId) throw new Error("Pi session changed");
      await this.finishIfComplete(version, state);
    } catch { if (!this.inactive()) this.stop("failed", "Could not inspect Pi completion state"); }
    finally {
      this.checking = false;
      // A newer settled event can arrive while an older snapshot is in flight.
      if (!this.inactive() && this.readyToCheck()) this.pollEnd(25);
    }
  }
  private async finishIfComplete(version: number, state: RecordValue) {
    if (this.inactive() || !this.isComplete(version, state)) return;
    await this.collectUsage();
    if (this.inactive() || !this.isComplete(version, state)) return;
    if (this.session && this.sessions && this.sessionId && this.reusable && !this.modelError) {
      await this.park(this.session, this.sessions, this.sessionId, version);
    } else this.stop(this.modelError ? "failed" : "finished", this.modelError);
  }
  private async park(session: Session, sessions: Sessions, id: string, version: number) {
    this.closing = this.cancellation ? { ...this.cancellation, sessionId: id } : { outcome: "finished", sessionId: id, error: null };
    try {
      if (this.toolChannel) await this.bindTools(null);
      await bounded(Promise.all(this.toolCalls), 1000);
    } catch (error) {
      console.error(JSON.stringify({ component: "pi", event: "session_unbind_failed", error: this.redact(String(error)) }));
      if (!this.settled) this.closeChild();
      return;
    }
    if (this.settled) return;
    if (version !== this.epoch || this.killTimer) { this.closeChild(); return; }
    const key = sessionKey(this.input.sessionDir, id);
    const old = sessions.get(key);
    if (old) discard(old);
    session.poolKey = key;
    session.parkedRunId = this.input.runId;
    session.owner = undefined;
    sessions.set(key, session);
    session.idleTimer = setTimeout(() => discard(session), PARKED_SESSION_MS);
    session.idleTimer.unref();
    const reusable = [...sessions.values()].filter(value => !value.stopping);
    if (reusable.length > 16) discard(reusable[0]!);
    this.closing.stopEvidence = this.cancellation ? "turn_cancelled" : "provider_idle";
    this.finalize();
  }
  private async collectUsage(cancelling = false) {
    if (this.session) this.session.stats = undefined;
    if (this.events) await bounded(this.events.collect(async () => {
      const stats = await this.inspectStats(cancelling);
      if (this.session) this.session.stats = stats;
      return stats;
    }), 750).catch(error => {
      console.error(JSON.stringify({ component: "pi", event: "usage_collection_failed", error: this.redact(String(error)) }));
    });
  }
  private pollEnd(delay: number) {
    clearTimeout(this.poll);
    this.poll = setTimeout(() => { void this.checkEnd(); }, delay);
  }
  private async abortWith(outcome: "failed" | "timed_out", error = outcome === "timed_out" ? "Pi deadline exceeded" : "Pi run aborted", retain = false) {
    if (this.abortRequest) return this.abortRequest;
    if (this.inactive()) { await this.done; return; }
    this.cancellation = { outcome, error, sessionId: this.sessionId };
    this.sessionSettled = false;
    this.epoch++;
    this.events?.interrupt();
    const request = (async () => {
      await this.startup;
      let response: RecordValue | undefined;
      if (this.child && !this.closing && !this.settled) {
        const keep = retain && this.reusable && this.session && this.sessions && this.sessionId && this.nativeTurnAbort;
        try {
          // Pi may resume queued input after aborting unless the queue was cleared.
          await bounded(this.send("clear_queue", {}, true));
          response = await bounded(this.send("abort", {}, true, true), keep ? this.nativeTimeoutMs : 250);
          if (response.success !== true) throw new Error("Pi rejected turn cancellation");
          await this.collectUsage(true);
          if (keep) {
            const state = await bounded(this.send("get_state", {}, true));
            if (state.sessionId !== this.sessionId || !nativeIdle(state) || this.asyncSubagents.size) throw new Error("Pi has not confirmed the turn stopped");
            await this.park(this.session!, this.sessions!, this.sessionId!, this.epoch);
            await this.done;
            return response;
          }
        } catch (cause) {
          if (keep && !this.settled) throw nativeError("unknown", "Pi turn stop is unconfirmed");
          console.error(JSON.stringify({ component: "pi", event: "abort_failed", error: this.redact(String(cause)) }));
        }
      }
      this.stop(outcome, error);
      if (!this.settled && this.closing && this.child) this.closeChild();
      await this.done;
      return response;
    })();
    this.abortRequest = request;
    return request;
  }
  private response(event: RecordValue) {
    const request = this.pending.get(String(event.id));
    if (!request) return;
    this.pending.delete(String(event.id));
    if (event.command !== request.type || typeof event.success !== "boolean") {
      request.reject(nativeError("unknown", "Pi RPC response correlation failed"));
      if (!String(event.id).startsWith("inspect:")) this.stop("failed", "Pi RPC response correlation failed");
      return;
    }
    if (request.envelope) request.resolve(event);
    else if (event.success === true) request.resolve(object(event.data));
    else request.reject(new Error(this.redact(typeof event.error === "string" ? event.error : "Pi RPC command failed")));
  }
  private agentEnd(event: RecordValue) {
    this.streaming = false; this.sessionSettled = false; this.epoch++;
    if (Array.isArray(event.messages)) {
      const last = event.messages.map(object).filter(message => message.role === "assistant").at(-1);
      if (last) this.modelError = messageError(last);
    }
  }
  private messageEnd(value: unknown) {
    const message = object(value);
    if (message.role === "assistant") this.modelError = messageError(message);
  }
  private retryEnd(event: RecordValue) {
    this.retrying = false;
    if (event.success === false) this.modelError = typeof event.finalError === "string" && event.finalError ? event.finalError : this.modelError || "Pi model retry failed";
  }
  private agentSettled(event: RecordValue) {
    this.sessionSettled = true; this.streaming = false; this.epoch++;
    if (event.aborted === true) this.modelError = "Pi run aborted";
    this.pollEnd(0);
  }
  async contextUsage() {
    if (this.inactive()) throw nativeError("unavailable", "Pi run is not active");
    await this.resourcesReady;
    if (this.pending.size >= 32) throw nativeError("unavailable", "Too many pending Pi protocol requests");
    const stats = await this.inspectStats(false, true);
    const usage = object(stats.contextUsage);
    const window = usage.contextWindow, used = usage.tokens;
    return {
      windowTokens: typeof window === "number" && Number.isSafeInteger(window) && window > 0 ? window : null,
      usedTokens: typeof used === "number" && Number.isSafeInteger(used) && used >= 0 ? used : null,
    };
  }
  private async inspectStats(cancelling = false, observation = false) {
    const id = observation ? `inspect:${this.sequence + 1}` : String(this.sequence + 1);
    try { return await bounded(this.send("get_session_stats", {}, cancelling, false, observation), 250); }
    finally { this.pending.delete(id); }
  }
  private writeUi(record: RecordValue): Promise<void> {
    if (this.inactive() || !this.child) return Promise.reject(new Error("Pi run is not active"));
    return new Promise((resolveWrite, reject) => this.child!.stdin.write(`${JSON.stringify(record)}\n`, error => error ? reject(error) : resolveWrite()));
  }
  private output?: ReturnType<typeof createOutput>;
  private clearLiveReply() {
    this.output?.finish();
    if (liveReplies.get(this.input.sessionDir)?.owner === this) liveReplies.delete(this.input.sessionDir);
    this.liveText = "";
    this.liveAt = "";
    this.liveBlock = undefined;
  }
  private readonly calls = new Map<number, { item: Tool; prefix: string }>();
  private clearLiveTools() {
    this.calls.clear();
    if (liveTools.get(this.input.sessionDir)?.owner === this) liveTools.delete(this.input.sessionDir);
  }
  private updateLiveTool(update: RecordValue) {
    const index = update.contentIndex;
    if (this.inactive() || typeof index !== 'number' || !Number.isSafeInteger(index) || index < 0) return;
    const content = object(update.partial).content;
    const block = object(Array.isArray(content) ? content[index] : update.toolCall);
    if (update.type === 'toolcall_start') {
      const callId = update.id ?? block.id, tool = update.toolName ?? block.name;
      if (typeof callId !== 'string' || !callId || callId.length > 200 || typeof tool !== 'string' || !/^[\w:.-]{1,100}$/.test(tool)) return;
      if (this.calls.size >= 32) this.calls.delete(this.calls.keys().next().value!);
      this.calls.set(index, { prefix: '', item: { kind: 'tool', id: this.input.runId, at: new Date().toISOString(),
        callId, tool, args: '{}', partial: true, argumentChars: 0, toolPhase: 'generating' } });
      liveTools.set(this.input.sessionDir, { owner: this, calls: this.calls });
      this.events?.progress('thinking', tool);
      return;
    }
    const call = this.calls.get(index);
    if (!call || call.item.toolPhase !== 'generating') return;
    if (update.type === 'toolcall_end') call.item = { ...call.item, toolPhase: 'ready' };
    if (update.type !== 'toolcall_delta' || typeof update.delta !== 'string') return;
    const delta = update.delta;
    const prefix = call.prefix + delta.slice(0, 512 - call.prefix.length);
    const args = prefix === call.prefix ? call.item.args : preview(call.item.tool, prefix, this.secrets);
    call.prefix = prefix;
    call.item = { ...call.item, args, argumentChars: (call.item.argumentChars ?? 0) + delta.length };
  }
  private updateLiveReply(event: RecordValue) {
    const update = object(event.assistantMessageEvent);
    const thinking = update.type === "thinking_delta";
    if (this.inactive() || (!thinking && update.type !== "text_delta") || typeof update.delta !== "string") return;
    const block = `${update.type}:${typeof update.contentIndex === 'number' ? update.contentIndex : 0}`;
    if (this.liveBlock !== block) {
      this.clearLiveReply();
      this.liveBlock = block;
    }
    if (!thinking) this.output?.append(update.delta);
    const limit = 24_000;
    const secrets = this.secrets.filter(Boolean).sort((a, b) => b.length - a.length);
    const capacity = limit + (secrets[0]?.length ?? 0);
    if (this.liveText.length >= capacity) return;
    this.liveText = (this.liveText + update.delta).slice(0, capacity);
    this.liveAt ||= new Date().toISOString();
    const masked = secrets.reduce((text, secret) => text.replaceAll(secret, "[redacted]"), this.liveText);
    let end = masked.length;
    for (const secret of secrets) {
      for (let size = Math.min(masked.length, secret.length - 1); size > 0; size--) {
        if (masked.endsWith(secret.slice(0, size))) { end = Math.min(end, masked.length - size); break; }
      }
    }
    liveReplies.set(this.input.sessionDir, { owner: this, item: { id: this.input.runId, at: this.liveAt, kind: "text", partial: true,
      text: providerText(masked.slice(0, end), [], limit, true), ...(thinking ? { thinking: true } : {}) } });
  }
  private publishSession(value: SessionEvent, kept?: string) {
    const publish = this.input.events?.session;
    if (!publish || this.input.resources === 'minimal') return;
    this.sessionEvents = this.sessionEvents.then(async () => {
      if (this.sessionClosed) return;
      if (value.type === 'compaction' && kept && this.sessionId) {
        const { sessionDir, cwd } = this.input;
        try {
          const file = await findPiSessionFile({ sessionDir, sessionId: this.sessionId, cwd });
          const last = file && await lastCompactedMessage(sessionDir, file, kept);
          if (last && last.length <= 512) value.lastMessageId = last;
        } catch { /* Boundary unknown. Keep the original turns visible. */ }
      }
      if (!this.sessionClosed) await publish(value);
    }).catch(cause => this.failStream('session_delivery_failed', cause, 'Pi session event delivery failed: '));
  }
  private compactEvent(event: RecordValue) {
    const reason = event.reason;
    const current = this.compaction ??= { id: String(++this.compactionCount), started: Date.now(),
      reason: reason === 'threshold' || reason === 'overflow' || reason === 'manual' ? reason : undefined };
    const base = { type: 'compaction' as const, id: current.id, reason: current.reason };
    const count = (value: unknown) => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
    if (event.type === 'compaction_start') this.publishSession({ ...base, state: 'running' });
    else if (event.type === 'summarization_retry_scheduled') {
      this.publishSession({ ...base, state: 'retrying', attempt: count(event.attempt) });
    } else {
      this.compaction = undefined;
      const result = object(event.result), usage = object(result.usage);
      const summary = typeof result.summary === 'string' ? result.summary : undefined;
      const state = event.aborted ? 'cancelled' : summary !== undefined && !event.errorMessage ? 'completed' : 'failed';
      this.publishSession({ ...base, state, durationMs: Math.max(0, Date.now() - current.started), willRetry: event.willRetry === true,
        tokensBefore: count(result.tokensBefore), estimatedTokensAfter: count(result.estimatedTokensAfter),
        inputTokens: count(usage.input), outputTokens: count(usage.output),
        error: typeof event.errorMessage === 'string' ? this.redact(event.errorMessage).slice(0, 500) : undefined,
        summary: summary && providerText(summary, this.secrets, 4096, true).slice(0, 4096), truncated: !!summary && summary.length > 4096,
      }, state === 'completed' && typeof result.firstKeptEntryId === 'string' ? result.firstKeptEntryId : undefined);
    }
  }
  private observe(event: RecordValue) {
    this.raw?.receive(event);
    this.touch(event);
    this.events?.receive(event);
  }
  private trackSubagents(event: RecordValue) {
    if (event.type === "tool_execution_end" && event.toolName === "subagent" && !event.isError && event.parentToolCallId === undefined) {
      const { mode, asyncId, deadlineAt, timeoutMs } = object(object(event.result).details);
      if (mode === "management" || typeof asyncId !== "string" || this.asyncSubagents.has(asyncId)) return;
      const timeout = typeof timeoutMs === "number" && Number.isFinite(timeoutMs) ? timeoutMs : 30 * 60_000;
      const deadline = typeof deadlineAt === "number" && Number.isFinite(deadlineAt) ? deadlineAt : Date.now() + timeout;
      this.asyncSubagents.set(asyncId, deadline + 30_000);
    } else if (event.type === "message_start") {
      const message = object(event.message);
      if (message.customType !== "subagent-notify") return;
      const runs = object(message.details).runs;
      if (!Array.isArray(runs)) return;
      for (const result of runs.map(object)) {
        for (const id of [result.runId, result.id]) if (typeof id === "string") this.asyncSubagents.delete(id);
      }
    } else return;
    clearTimeout(this.subagentTimer);
    if (this.asyncSubagents.size) {
      const delay = Math.max(1, Math.min(2 ** 31 - 1, Math.min(...this.asyncSubagents.values()) - Date.now()));
      this.subagentTimer = setTimeout(() => {
        void this.abortWith("timed_out", "Pi subagent completion was not received before its deadline").catch(error => {
          console.error(JSON.stringify({ component: "pi", event: "subagent_timeout_stop_failed", error: this.redact(String(error)) }));
        });
      }, delay);
    } else if (this.readyToCheck()) this.pollEnd(0);
  }
  private receive(value: unknown) {
    const event = object(value);
    if (event.type === "response" && typeof event.id === "string" && event.id.startsWith("inspect:")) {
      this.response(event);
      return;
    }
    // Raw observers mirror the current fragment synchronously, including the last one before a pause.
    const update = object(event.assistantMessageEvent);
    const toolUpdate = event.type === 'message_update' && String(update.type).startsWith('toolcall_');
    if (toolUpdate) this.updateLiveTool(update);
    this.observe(event);
    this.trackSubagents(event);
    switch (event.type) {
      case "response": this.response(event); break;
      case "agent_start": this.clearLiveReply(); this.streaming = true; this.sessionSettled = false; this.modelError = null; this.epoch++; break;
      case "auto_retry_end": this.retryEnd(event); break;
      case 'compaction_start': case 'summarization_retry_scheduled':
        this.sessionSettled = false; this.epoch++;
        if (event.type === 'compaction_start' || (this.compaction && event.source !== 'branchSummary')) this.compactEvent(event);
        break;
      case 'compaction_end': this.compactEvent(event); break;
      case "message_start": if (object(event.message).role === "assistant") { this.clearLiveReply(); this.clearLiveTools(); } break;
      case "message_update": {
        if (!toolUpdate) this.updateLiveReply(event);
        break;
      }
      case "tool_execution_start": case "tool_execution_end": {
        for (const [index, call] of this.calls) if (call.item.callId === event.toolCallId) {
          if (event.type === 'tool_execution_end') this.calls.delete(index);
          else call.item = { ...call.item, toolPhase: 'executing' };
        }
        break;
      }
      case "auto_retry_start": this.clearLiveTools(); this.clearLiveReply(); this.retrying = true; this.sessionSettled = false; this.epoch++; break;
      case "message_end": if (object(event.message).role === "assistant") this.clearLiveReply(); this.messageEnd(event.message); break;
      case "agent_end": this.agentEnd(event); break;
      case "agent_settled": this.agentSettled(event); break;
    }
  }
  private attach(session: Session) {
    this.session = session;
    this.child = session.child;
    this.toolChannel = session.tools;
    if (session.tools) this.secrets.push(session.tools.token);
    clearTimeout(session.idleTimer);
    session.parkedRunId = undefined;
    session.owner = this;
  }
  private static listen(session: Session, sessions?: Sessions) {
    const { child } = session;
    const fail = (message: string) => {
      const run = session.owner;
      if (!run && sessions) discard(session);
      else if (run?.closing) run.closeChild();
      else run?.stop("failed", message);
    };
    child.stdin.on("error", () => fail("Pi stdin failed"));
    child.stdout.setEncoding("utf8"); child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      const run = session.owner;
      if (run) run.stderr = (run.stderr + chunk).slice(-8000);
    });
    child.stdout.on("data", rpcLines(value => {
      const run = session.owner;
      if (run) run.receive(value);
      else if (["agent_start", "compaction_start", "extension_ui_request"].includes(String(object(value).type))) fail("Unexpected work in idle Pi session");
    }, fail));
    const close = () => {
      clearTimeout(session.idleTimer);
      if (session.poolKey && sessions?.get(session.poolKey) === session) sessions.delete(session.poolKey);
      void session.tools?.close();
    };
    void child.closed.then(() => { close(); session.owner?.finalize(); }, error => {
      close();
      if (session.owner) session.owner.unconfirmedClosure(error);
      else console.error(JSON.stringify({ component: "pi", event: "idle_session_stop_unconfirmed", error: String(error) }));
    });
  }
  private async loadResources(config: PiLaunchConfig) {
    const state = await this.send("get_state");
    if (this.resumeSessionId !== null && state.sessionId !== this.resumeSessionId) throw new Error("Pi resumed a different session than the requested execution context. Start a new conversation.");
    if (this.input.model) {
      const model = object(state.model);
      const selected = this.input.model.includes("/") ? `${model.provider}/${model.id}` : model.id;
      if (selected !== this.input.model) throw new Error("Pi selected a different model than the authorized build");
    }
    if (typeof state.sessionId === "string") {
      this.sessionId = state.sessionId;
      config.options.onSessionIdentified?.(state.sessionId);
    }
    const session = this.session!;
    const resources = session.resources ??= await this.send("get_commands");
    this.templateProfile = config.agentDir;
    this.commandDirectory = commandDirectory(resources.commands, text => this.redact(text));
    const commands = this.commandDirectory.commands.filter(item => !piSessionCommands.some(builtin => builtin.name === item.name)).slice(0, 2048);
    this.publishSession({ type: 'commands', commands });
    const report = this.events?.resources(config.version, resources.commands,
      new Set([config.extension, config.web, ...config.resources.extensions].filter(Boolean)).size);
    if (!session.stats) await report;
    else void report;
    await this.events?.initialize(() => session.stats ? Promise.resolve(session.stats) : this.inspectStats());
    return { state, commands };
  }
  commands(): ProviderCommandsV1 | null {
    if (this.inactive() || this.session?.owner !== this) return null;
    return this.commandDirectory ?? { commands: [] };
  }
  async template(name: string) {
    if (!this.templateProfile || !this.commands()?.commands.some(item => item.name === name && item.source === 'prompt')) return null;
    const text = await previewTemplate(this.session?.resources?.commands, this.templateProfile, this.input.cwd, name);
    return text && this.commands() && providerText(stripVTControlCharacters(text), this.secrets, text.length + 16) === text ? text : null;
  }
  private async submitPrompt(fields: RecordValue) {
    const accepted = await this.send("prompt", fields);
    // Pi 1.3 explicitly reports commands/input handlers that started no model turn.
    // A fresh state check still protects independently started work and UI replies.
    if (accepted.disposition === "handled" && !this.streaming) { this.sessionSettled = true; this.epoch++; this.pollEnd(0); }
  }
  private async submitCommand(name: unknown, commands: ProviderCommandsV1['commands']) {
    const match = /^\/([^\s/]+)(?:\s+([\s\S]*))?$/u.exec(this.input.prompt);
    if (typeof name !== 'string' || match?.[1] !== name || this.input.resources === 'minimal') throw Error('Invalid session command');
    if (name !== 'compact') {
      if (!commands.some(item => item.name === name)) throw Error('Provider command is no longer available');
      return this.submitPrompt({ message: this.input.prompt, images: imagesFor(this.input.images) });
    }
    if (!this.resumeSessionId || this.input.images?.length) throw Error('Compaction requires an existing session without images');
    const previous = this.compactionCount;
    try {
      const result = await this.send('compact', match[2] ? { customInstructions: match[2] } : {});
      if (this.compaction || previous === this.compactionCount) this.compactEvent({ type: 'compaction_end', result, reason: 'manual' });
      if (!this.streaming) { this.sessionSettled = true; this.epoch++; }
    } catch (error) {
      if (this.compaction || previous === this.compactionCount) this.compactEvent({ type: 'compaction_end', reason: 'manual',
        aborted: !!this.cancellation, errorMessage: String(error) });
      throw error;
    }
  }
  private async prompt(config: PiLaunchConfig, warm = false) {
    const version = this.epoch;
    this.resourcesReady = (async () => {
      if (this.toolChannel && this.sessions) {
        // A new Pi process acknowledges only after session_start handlers run.
        await this.bindTools(this.input.runId, !warm || this.liveTools(config) ? config : undefined, warm ? 1000 : 30_000);
      }
      return this.loadResources(config);
    })();
    try {
      const { state, commands } = await this.resourcesReady;
      // An extension can start a turn between leases or during prompt preflight.
      if (this.input.providerOptions?.command !== undefined) {
        if (this.compaction || !this.isIdle(version, state)) throw Error('Session command requires an idle Pi session');
        await this.submitCommand(this.input.providerOptions.command, commands);
      } else await this.submitPrompt({ message: this.input.prompt, images: imagesFor(this.input.images),
        ...(warm ? { streamingBehavior: "followUp" } : {}) });
      // Settlement from an extension turn cannot complete this Run before its prompt is accepted.
      this.awaitingInitialPrompt = false;
      if (this.readyToCheck()) this.pollEnd(0);
    } catch (error) { if (!this.inactive()) this.stop("failed", error instanceof Error ? error.message : "Pi prompt failed"); }
  }
  private async prepare(config: PiLaunchConfig) {
    try {
      if (this.resumeSessionId !== null) {
        const error = await validatePiSessionResume({ sessionDir: this.input.sessionDir, sessionId: this.resumeSessionId, cwd: this.input.cwd });
        if (this.inactive()) return;
        if (error) { this.stop("failed", `${error}. Start a new conversation.`); return; }
      }
      const restricted = this.input.providerOptions?.chronaRestrictedDelegation === true;
      const invalid = await inspectPiLaunch(config, false, restricted);
      if (this.inactive()) return;
      if (invalid) { this.stop("unavailable", invalid); return; }
      this.nativeTurnAbort = config.version !== "0.85.0";
      const browser = config.browserExtension && !restricted ? config.options.browsers?.ensure() ?? null : null;
      const args = piArguments(config, { ...this.input, sessionId: "session" }, this.input.systemPrompt, browser);
      const liveTools = this.liveTools(config);
      const key = JSON.stringify([piRevision(config, this.input.cwd), config.command, config.version, config.agentDir, config.options.configurationRevision,
        config.options.executionMode, browser, resolve(this.input.cwd), resolve(this.input.sessionDir), args, this.input.resources,
        ...(liveTools ? [] : [Boolean(this.input.beforeAgentStart), this.toolDefinitions()])]);
      if (this.input.tools?.length && !this.input.callTool) throw new Error("Pi Run tool callback is missing");
      const warmKey = this.resumeSessionId === null ? null : sessionKey(this.input.sessionDir, this.resumeSessionId);
      const warm = warmKey === null ? undefined : this.sessions?.get(warmKey);
      if (warm && this.sessions && warmKey !== null) {
        if (!restricted && !warm.stopping && warm.key === key && (!warm.tools || warm.tools.connected())) {
          config.options.onSessionReuse?.(warm.launchRunId);
          this.sessions.delete(warmKey);
          this.attach(warm);
          this.touch();
          void this.prompt(config, true);
          return;
        }
        discard(warm);
        await warm.child.closed;
        if (this.inactive()) return;
      }
      if (profileOverlaps(config.agentDir, resolve(this.input.cwd))) { this.stop("unavailable", "Pi profile must be separate from the working directory"); return; }
      let session: Session | undefined;
      if (liveTools || this.input.tools?.length || this.input.beforeAgentStart) await this.openToolChannel(config, raw => session?.owner?.receiveTool(raw));
      if (this.inactive()) return;
      const child = (config.options.launch ?? launchPiProcess)({ file: config.command,
        args: piArguments(config, this.input, this.input.systemPrompt, browser), cwd: resolve(this.input.cwd), helperPath: config.options.processHelper,
        env: { ...piEnvironment(config), ...(this.toolChannel ? { CHRONA_TOOL_CHANNEL: this.toolChannel.endpoint, CHRONA_TOOL_CHANNEL_TOKEN: this.toolChannel.token } : {}), ...(browser ? { CHRONA_BROWSER: browser } : {}) } });
      session = { child, key, tools: this.toolChannel, launchRunId: this.input.runId };
      this.attach(session);
      PiRun.listen(session, this.sessions);
      this.touch();
      void this.prompt(config);
    } catch (error) {
      if (this.inactive()) return;
      console.error(JSON.stringify({ component: "pi", event: "run_start_failed", error: this.redact(String(error)) }));
      this.stop("unavailable", "Could not start Pi");
    }
  }
  private liveTools(config: PiLaunchConfig) {
    return supportsLivePiTools(config.version) && this.input.providerOptions?.chronaRestrictedDelegation !== true;
  }
  private toolBindingData(config: PiLaunchConfig) {
    const live = this.liveTools(config);
    const deferred = this.deferredTools(config);
    const discovery = this.input.tools?.some(tool => !tool.direct) === true;
    return { deferred, tools: this.toolDefinitions(), ...(live ? {
      live, discovery, searchTools: this.input.searchTools === true || discovery,
      systemPrompt: [this.input.systemPrompt, discovery ? formatDeferredToolPrompt(this.input.tools ?? [], "codemode") : ""].filter(Boolean).join("\n\n"),
    } : {}) };
  }
  private toolDefinitions() {
    return this.input.tools?.map(({ reference: _reference, ...definition }) => definition) ?? [];
  }
  private deferredTools(config: PiLaunchConfig) {
    return config.version !== "0.85.0" && this.input.providerOptions?.chronaRestrictedDelegation !== true;
  }
  private async openToolChannel(config: PiLaunchConfig, onMessage: (raw: unknown) => void) {
    const { tools = [], callTool } = this.input;
    if (new Set(tools.map(tool => tool.name)).size !== tools.length) throw new Error("Pi Run tool names collide");
    if (tools.length && !callTool) throw new Error("Pi Run tool callback is missing");
    const channel = await createLoopbackChannel({ onMessage });
    if (this.inactive()) { await channel.close(); return; }
    this.toolChannel = channel;
    if (!this.sessions) void channel.ready.then(() => channel.send(this.toolBindingData(config))).catch(error => {
      if (!this.inactive()) this.stop("failed", error instanceof Error ? error.message : "Pi tool channel closed");
    });
  }
  private async bindTools(binding: string | null, config?: PiLaunchConfig, ackTimeoutMs = 1000) {
    const channel = this.toolChannel!;
    this.boundTools = binding;
    const ack = this.toolBinding = Promise.withResolvers<void>();
    try {
      await bounded(channel.ready, 5000);
      channel.send({ binding, ...(config ? this.toolBindingData(config) : {}) });
      await bounded(ack.promise, ackTimeoutMs);
    } finally { this.toolBinding = undefined; }
  }
  private receiveTool(raw: unknown) {
    const { id, request, binding, bound, hook } = object(raw);
    if (this.toolBinding && bound === this.boundTools) { this.toolBinding.resolve(); return; }
    if (this.inactive() || this.sessions && (this.boundTools === null || binding !== this.boundTools)) return;
    if (hook === "before-agent-start" && typeof id === "string") {
      const channel = this.toolChannel!;
      void Promise.resolve().then(() => this.input.beforeAgentStart?.() ?? []).then(output => {
        if (channel.connected()) channel.send({ id, output });
      }).catch(() => {
        if (channel.connected()) channel.send({ id, error: "Run hook unavailable" });
      });
      return;
    }
    const parsed = runtimeToolCallSchema.safeParse(request);
    if (typeof id !== "string" || !parsed.success) throw new Error("Invalid Pi tool channel request");
    const channel = this.toolChannel!;
    if (!this.input.tools?.some(tool => tool.name === parsed.data.name) || !this.input.callTool) {
      channel.send({ id, error: "forbidden: Tool is outside the current Chrona Run binding" });
      return;
    }
    const call = this.input.callTool(parsed.data).then(output => {
      if (channel.connected()) channel.send({ id, output });
    }, error => {
      if (channel.connected()) channel.send({ id, error: this.redact(`${object(error).code ?? "failed"}: ${error instanceof Error ? error.message : "Tool call failed"}`) });
    }).catch(error => this.stop("failed", error instanceof Error ? error.message : "Pi tool channel failed"));
    this.toolCalls.add(call);
    void call.then(() => this.toolCalls.delete(call));
  }
  start(config: PiLaunchConfig) {
    this.secrets = [this.input.token, ...Object.entries(piEnvironment(config)).flatMap(([key, value]) => (/API_KEY$|_PROXY$/i.test(key)) && value ? [value] : [])];
    const events = this.input.events;
    if (events?.output) this.output = createOutput(events.output.bind(events), error =>
      console.error(JSON.stringify({ component: "pi", event: "output_delivery_failed", error: this.redact(String(error)) })), () => this.secrets);
    if (events?.raw) this.raw = new PiRawRecords(events.raw.bind(events), this.secrets, message => this.stop("failed", message));
    this.events = new PiEvents(this.input, this.secrets, record => this.writeUi(record), message => { void this.abortWith("failed", message).catch(() => {}); });
    if (this.input.deadline !== null) {
      const remaining = this.input.deadline.getTime() - Date.now();
      if (!Number.isFinite(remaining) || remaining <= 0) { this.stop("timed_out", "Pi deadline exceeded"); return; }
      this.armDeadline();
    }
    this.startup = this.prepare(config);
  }
  private armDeadline() {
    if (this.settled || this.input.deadline === null) return;
    const remaining = this.input.deadline.getTime() - Date.now();
    if (remaining <= 0) {
      if (!this.cancellation) { void this.abortWith("timed_out").catch(() => {}); return; }
      const error = "Pi deadline exceeded";
      this.cancellation = { outcome: "timed_out", error, sessionId: this.sessionId };
      if (this.closing && this.child) {
        this.closing = this.cancellation;
        this.closeChild();
      } else this.stop("timed_out", error);
      return;
    }
    this.timer = setTimeout(() => this.armDeadline(), Math.min(remaining, 2_147_483_647));
  }
  /** Escape hatch on this exact process. Never replays a request after uncertainty. */
  async native(request: RecordValue): Promise<RecordValue> {
    const command = nativeRequest(request, this.input.model);
    if (this.inactive()) throw nativeError("unavailable", "Pi run is not active");
    if (this.nativeInFlight >= 32) throw nativeError("unavailable", "Too many pending Pi protocol requests");
    this.nativeInFlight++;
    try {
      try { await this.startup; await this.resourcesReady; }
      catch { throw nativeError("unavailable", "Pi startup did not complete"); }
      if (this.inactive() || !this.child) throw nativeError("unavailable", "Pi run is not active");
      return await this.nativeCommand(command);
    } finally {
      this.nativeInFlight--;
      if (!this.inactive() && this.readyToCheck()) this.pollEnd(0);
    }
  }
  private async nativeSend(type: string, fields: RecordValue = {}, envelope = false) {
    const id = String(this.sequence + 1);
    try { return await bounded(this.send(type, fields, false, envelope), this.nativeTimeoutMs); }
    catch {
      this.stop("failed", "Pi native request outcome is unknown; do not replay");
      throw nativeError("unknown", "Pi native request outcome is unknown; do not replay");
    } finally { this.pending.delete(id); }
  }
  private async nativeCommand({ type, fields, callerId }: ReturnType<typeof nativeRequest>) {
    const wasSettled = this.sessionSettled, version = ++this.epoch;
    if (promptCommands.has(type)) this.sessionSettled = false;
    if (!["get_state", "get_messages", "get_session_stats", "get_commands", "get_available_models"].includes(type)) this.reusable = false;
    if (type === "abort") return nativeResponse(await this.nativeAbort(), callerId, this.secrets);
    const response = await this.nativeSend(type, type === "prompt" ? { streamingBehavior: "steer", ...fields } : fields, true);
    if (response.success === true && !this.inactive()) await this.synchronizeNative();
    this.nativeSettlement(type, response, version, wasSettled);
    return nativeResponse(response, callerId, this.secrets);
  }
  private async nativeAbort() {
    let response: RecordValue | undefined;
    try { response = await this.abortWith("failed"); }
    catch { throw nativeError("unknown", "Pi abort closure is unconfirmed; do not replay"); }
    if (!response) throw nativeError("unknown", "Pi abort response is unavailable; do not replay");
    return response;
  }
  private nativeSettlement(type: string, response: RecordValue, version: number, wasSettled: boolean) {
    // A rejected prompt starts no turn. Restore settlement only if no newer event changed it.
    if (response.success === false && version === this.epoch) this.sessionSettled = wasSettled;
    if (type === "prompt" && response.success === true && object(response.data).disposition === "handled" && !this.streaming) this.sessionSettled = true;
  }
  private async synchronizeNative() {
    const state = await this.nativeSend("get_state");
    if (typeof state.sessionId === "string" && this.sessionId !== null && state.sessionId !== this.sessionId) {
      this.stop("failed", "Pi native command changed the bound session; outcome is unknown");
      throw nativeError("unknown", "Pi native state synchronization failed; do not replay");
    }
    if (state.isStreaming === true || state.isCompacting === true || Number(state.pendingMessageCount) > 0) this.sessionSettled = false;
  }
  async inject(message: string, images?: ProviderRunInput["images"]) {
    if (this.inactive()) throw new Error("Pi run is not active");
    this.epoch++; this.sessionSettled = false;
    await this.startup;
    await this.resourcesReady;
    // Pi decides atomically: steer while busy, start a turn if already idle.
    // Queue-only steer/follow_up can strand input after agent_settled.
    await this.submitPrompt({ message, images: imagesFor(images), streamingBehavior: "steer" });
  }
  async abort() {
    await this.abortWith("failed", undefined, true);
    if (this.closing?.stopEvidence === "turn_cancelled") return;
    const session = this.session;
    if (session?.parkedRunId === this.input.runId && this.sessions) {
      discard(session);
      await session.child.closed;
    }
  }
}

/** Pi 0.85.0 and 1.x (1.3.0 or later) all expose the session-level agent_settled boundary. */
export function createPiSessions() {
  const sessions: Sessions = new Map();
  return {
    createProvider: (options: PiProviderOptions) => createPiProvider(options, sessions),
    async stopIdle(runId: string) {
      const session = [...sessions.values()].find(value => value.parkedRunId === runId);
      if (!session) return false;
      discard(session);
      await session.child.closed;
      return true;
    },
    async close() {
      const idle = [...sessions.values()];
      for (const session of idle) discard(session);
      await Promise.all(idle.map(session => session.child.closed));
    },
  };
}

export function createPiProvider(options: PiProviderOptions, sessions?: Sessions) {
  return {
    name: "pi",
    transcript: readPiTranscript,
    supportsRunModel: true,
    async health() {
      const error = await inspectPiLaunch(piLaunchConfig(options), true);
      return { available: error === null, sandboxed: false, error };
    },
    complete: createPiCompletion(options),
    start(input) {
      const run = new PiRun(piRunInput(input, options), options.idleTimeoutMs, options.nativeTimeoutMs, sessions);
      run.start(piLaunchConfig(options));
      return {
        commands: () => run.commands(), template: (name: string) => run.template(name), contextUsage: () => run.contextUsage(), done: run.done,
        native: request => run.native(request),
        inject: (message: string, images?: ProviderRunInput["images"]) => run.inject(message, images), abort: () => run.abort(),
      };
    },
  } satisfies ProviderAdapter;
}
