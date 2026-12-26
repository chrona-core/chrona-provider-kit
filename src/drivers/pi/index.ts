import { agentHookContribution } from "../../../internal/contracts/src/steward/index";
import { randomUUID } from "node:crypto";
import { hostname, platform } from "node:os";
import { createPiSessions } from "./adapter/index";
import { createPiProvider, readPiLiveReply, readPiLiveTools, type PiProviderOptions } from "./adapter/pi-provider";
import { piTranscriptPage } from "./adapter/pi-transcript";
import { createPiToolProgress, mergePiSubagentCompletion, projectPiSubagents } from "./adapter/subagent-transcript";
import type { SubagentProjection } from "../../../internal/contracts/src/steward/index";
import { findPiSessionFile } from "./adapter/pi-session-resume";
import { readPiModelCatalog, piModelCatalogPage } from "./adapter/pi-model-catalog";
import { launchPiProcess } from "./adapter/pi-process";
import { inspectPiLaunch, piEnvironment, piLaunchConfig, piRevision } from "./adapter/pi-launch";
import { modernPi } from "./adapter/pi-resources";
import type { AgentDriver, LocalProviderDriver, RemoteOutcome, ToolResult } from "../../driver";
import { digestOf, ProviderError } from "../../shell/operations";
import { localContext, localProcessLauncher } from "../../transport/local";

async function scanCompleteTranscript(sessionDir: string, file: string, seen: Set<string>, cursor?: string, onItem?: (item: Awaited<ReturnType<typeof piTranscriptPage>>["items"][number]) => Promise<void>) {
  let nextCursor = cursor;
  for (;;) {
    let page: Awaited<ReturnType<typeof piTranscriptPage>>;
    try { page = await piTranscriptPage({ sessionDir, followFile: file, limit: 300, cursor: nextCursor }); }
    catch (error) {
      if (nextCursor && error && typeof error === "object" && "code" in error && error.code === "cursor_expired") {
        nextCursor = undefined;
        continue;
      }
      throw error;
    }
    for (const item of page.items) {
      if (item.id === "pi:transcript-tail-truncated" || (item.kind === "text" && item.partial)) continue;
      if (item.id && !seen.has(item.id)) {
        seen.add(item.id);
        await onItem?.(item);
      }
    }
    if (!page.nextCursor || page.nextCursor === nextCursor) return page.nextCursor ?? undefined;
    nextCursor = page.nextCursor;
  }
}

type RemotePi = { workspace: string; receipts: string; options: PiProviderOptions };
export function createPiDriver(): LocalProviderDriver<PiProviderOptions>;
export function createPiDriver(remote: RemotePi): AgentDriver;
export function createPiDriver(remote?: RemotePi): LocalProviderDriver<PiProviderOptions> | AgentDriver {
  return remote ? createRemotePiDriver(remote) : createPiSessions();
}

function createRemotePiDriver({ workspace, receipts, options }: RemotePi): AgentDriver {
  const provider = createPiProvider(options);
  const sessions = createPiSessions();
  const minimal = () => ({ ...options, command: options.cleanCommand ?? options.command, userEnvironment: undefined, userPath: undefined });
  let catalog: { revision: string; expires: number; pending: ReturnType<typeof readPiModelCatalog> } | undefined;
  const contexts = new Set<string>();
  return {
    commandsVersion: 1,
    async health() {
      return { ...await provider.health(), name: "Pi", supportsRunModel: true, complete: false,
        hostname: hostname(), platform: platform(), workspaceRoot: workspace, beforeAgentStart: true };
    },
    async restrictedConversationVersion(fresh = false) {
      const config = piLaunchConfig(minimal());
      return modernPi(config.version) && await inspectPiLaunch(config, !fresh, true) === null ? config.version : null;
    },
    async piDiagnostics() {
      const config = piLaunchConfig(minimal());
      const normal = piLaunchConfig(options);
      const error = await inspectPiLaunch(normal, true);
      const env = piEnvironment(normal);
      const tools = ["git", "bun", "node", "nix", "python3", "ffmpeg", "ffprobe", "rea", "google-chrome", "agent-browser"];
      return { version: error ? null : normal.version, pin: config.options.expectedVersion ?? "1.5.2",
        restricted: modernPi(config.version) && await inspectPiLaunch(config, true, true) === null,
        runtime: !!env.XDG_RUNTIME_DIR, desktop: !!(env.DISPLAY || env.WAYLAND_DISPLAY), ssh: !!env.SSH_AUTH_SOCK,
        missing: tools.filter(tool => !Bun.which(tool, { PATH: env.PATH ?? "" })) };
    },
    async listModels(cursor, cwd) {
      const normal = piLaunchConfig(options);
      const revision = piRevision(normal, cwd);
      if (!catalog || catalog.revision !== revision || catalog.expires <= Date.now()) {
        const pending = readPiModelCatalog(options, cwd);
        catalog = { revision, expires: Date.now() + 15_000, pending };
        void pending.catch(() => { if (catalog?.pending === pending) catalog = undefined; });
      }
      return piModelCatalogPage(await catalog.pending, cursor);
    },
    closeIdle: () => sessions.close(),
    async stopIdle(id, launchId) {
      if (await sessions.stopIdle(id)) return;
      if (await localProcessLauncher(receipts, launchId).reconcile() !== "stopped") {
        throw new ProviderError("unknown", "Idle Pi process stop is unconfirmed");
      }
    },
    async recoverStop(id) {
      const evidence = await localProcessLauncher(receipts, id).reconcile();
      if (!evidence) return null;
      return { outcome: "failed", sessionId: null, error: evidence === "never_started"
        ? "Daemon restarted before Pi launched" : "Daemon restarted. Pi descendants are confirmed stopped; the previous turn outcome is unknown." };
    },
    async startSession(run, emit, beforeLaunch, restriction) {
      const launchOptions = restriction ? minimal() : options;
      if (restriction && (!modernPi(restriction.piVersion) || restriction.piVersion !== (launchOptions.expectedVersion ?? "1.5.2"))) {
        throw new ProviderError("conflict", "Restricted Pi version changed");
      }
      if (contexts.has(run.contextKey)) {
        const done = Promise.resolve<RemoteOutcome>({ outcome: "unavailable", sessionId: null, error: "Remote context is already running" });
        const unavailable = async () => { throw new ProviderError("conflict", "Remote context is already running"); };
        return { done, inject: unavailable, abort: unavailable, toolResult: unavailable };
      }
      contexts.add(run.contextKey);
      try {
        const context = await localContext(workspace, run.contextKey);
        const { sessionDir } = context;
        const cwd = run.cwd ?? context.cwd;
        const launcher = localProcessLauncher(receipts, run.operationId);
        let sessionId = run.sessionId;
        const backend = sessions.createProvider({ ...launchOptions,
          onSessionIdentified: id => { sessionId = id; }, onSessionReuse: beforeLaunch, launch: input => {
          if (!input.args.includes("--session-dir")) return (options.launch ?? launchPiProcess)(input);
          beforeLaunch();
          return launcher.launch(input.file, input.args, { cwd: input.cwd, env: input.env, timeoutMs: input.timeoutMs, helperPath: input.helperPath });
        } });
        const seen = new Set<string>();
        const sessionFile = () => sessionId === null ? Promise.resolve(null) : findPiSessionFile({ sessionDir, sessionId, cwd });
        let file = await sessionFile();
        let cursor = file ? await scanCompleteTranscript(sessionDir, file, seen) : undefined;
        const previews = new Map<string, { at: number; chars: number; phase: string }>();
        let previewTimer: ReturnType<typeof setTimeout> | undefined;
        function mirrorArguments() {
          const pending = new Set(previews.keys());
          for (const { tool, at, args, argumentChars = 0, toolPhase, callId } of readPiLiveTools({ sessionDir, runId: run.operationId })) {
            if (!callId || !toolPhase || toolPhase === 'interrupted') continue;
            pending.delete(callId);
            const prior = previews.get(callId), now = Date.now();
            if (prior?.phase === toolPhase) {
              if (argumentChars === prior.chars) continue;
              if (prior.chars && now - prior.at < 150) {
                previewTimer ??= setTimeout(() => { previewTimer = undefined; mirrorArguments(); }, 150);
                continue;
              }
            }
            emit({ kind: 'live_tool', callId, draft: { tool, at, args, argumentChars, toolPhase } });
            previews.set(callId, { at: now, chars: argumentChars, phase: toolPhase });
          }
          for (const callId of pending) {
            previews.delete(callId);
            emit({ kind: 'live_tool', callId });
          }
        }
        let partial = "";
        let thinking: true | undefined;
        const progress = createPiToolProgress();
        const subagentCalls = new Map<string, Extract<Awaited<ReturnType<typeof piTranscriptPage>>['items'][number], { kind: 'tool' }>>();
        const asyncLaunches = new Map<string, SubagentProjection>();
        let mirroring: Promise<void> = Promise.resolve();
        function mirror(includeLive = false) {
          mirroring = mirroring.then(async () => {
            file = await sessionFile();
            if (file) cursor = await scanCompleteTranscript(sessionDir, file, seen, cursor, async item => {
              if (item.kind === "tool" && item.tool === "subagent" && item.callId) {
                subagentCalls.set(item.callId, item);
              } else if (item.kind === "result" && item.tool === "subagent" && item.callId) {
                if (item.subagent) {
                  const launch = asyncLaunches.get(item.subagent.id);
                  if (item.subagent.status !== "waiting") asyncLaunches.delete(item.subagent.id);
                  emit({ kind: "transcript_item", item: launch ? { ...item, subagent: mergePiSubagentCompletion(launch, item.subagent) } : item });
                  return;
                }
                const call = subagentCalls.get(item.callId);
                subagentCalls.delete(item.callId);
                const projected = await projectPiSubagents(call ? [call, item] : [item], { sessionDir, limit: 300, live: progress });
                for (const child of projected) {
                  if (child.kind !== "result") continue;
                  const projection = child.subagent;
                  if (projection?.status === "running" && !projection.batchId && projection.id !== item.callId) {
                    asyncLaunches.set(projection.id, projection);
                    if (asyncLaunches.size > 300) asyncLaunches.delete(asyncLaunches.keys().next().value!);
                  }
                  emit({ kind: "transcript_item", item: child });
                }
                return;
              }
              if (item.kind === "text" && partial) {
                emit({ kind: "live_partial", text: "" });
                partial = "";
                thinking = undefined;
              }
              emit({ kind: "transcript_item", item });
            });
            const last = includeLive ? readPiLiveReply({ sessionDir, runId: run.operationId }) : undefined;
            const text = last?.kind === "text" && last.partial ? last.text : "";
            const nextThinking = last?.kind === "text" ? last.thinking : undefined;
            if (text !== partial || nextThinking !== thinking) {
              emit({ kind: "live_partial", text, ...(nextThinking ? { thinking: true } : {}) });
              partial = text;
              thinking = nextThinking;
            }
          });
          return mirroring;
        }
        const pending = new Map<string, PromiseWithResolvers<unknown>>();
        const delivered = new Map<string, string>();
        const names = new Set(run.tools.map(tool => tool.name));
        const handle = backend.start({ runId: run.operationId, token: randomUUID(), lane: "foreground", cwd, sessionDir,
          sessionId: run.sessionId, prompt: run.prompt, systemPrompt: `${run.systemPrompt}\nRemote host: ${hostname()} (${platform()}). Remote working directory: ${cwd}`,
          deadline: run.deadline ? new Date(run.deadline) : null, resources: restriction ? "minimal" : "configured", model: run.model, images: run.images,
          providerOptions: restriction ? { ...run.providerOptions, chronaRestrictedDelegation: true } : run.providerOptions,
          tools: run.tools.map(tool => ({ ...tool, reference: randomUUID() })),
          events: {
            async session(value) { emit({ kind: 'session', value }); },
            async progress() {}, async usage() {}, async resources() {},
            async question() { return { decision: "cancel" }; },
            async raw(event) {
              if (event.type === 'message_update' || event.type === 'message_end' || event.type === 'tool_execution_start' || event.type === 'tool_execution_end' || event.type === 'auto_retry_start') mirrorArguments();
              if (event.type === 'message_update' && String((event.assistantMessageEvent as { type?: string })?.type).startsWith('toolcall_')) return;
              const callId = progress.receive(event);
              if (callId && event.type !== "tool_execution_end") {
                if (event.type === "tool_execution_start") await mirror();
                const output = progress.output(callId), subagents = progress.read(callId);
                if (output || subagents || event.type === "tool_execution_update") emit({ kind: "live_tool", callId, output, subagents });
              }
              if (event.type === "message_update" || event.type === "message_end" || event.type === "tool_execution_end" || event.type === "agent_end") await mirror(true);
            },
          },
          ...(run.beforeAgentStart ? { async beforeAgentStart() {
            const callId = randomUUID(), reply = Promise.withResolvers<unknown>();
            pending.set(callId, reply);
            const timer = setTimeout(() => reply.resolve([]), 1700);
            try {
              emit({ kind: "before_agent_start", callId });
              const output = await reply.promise;
              return Array.isArray(output) ? output.slice(0, 4).map(value => agentHookContribution.parse(value)) : [];
            } finally { clearTimeout(timer); pending.delete(callId); }
          } } : {}),
          async callTool({ name, args, key, timeoutSeconds }) {
            if (!names.has(name)) throw new ProviderError("invalid", "Tool is outside the admitted catalog");
            const callId = randomUUID();
            const reply = Promise.withResolvers<unknown>();
            pending.set(callId, reply);
            try {
              emit({ kind: "tool_call", callId, name, args, key, timeoutSeconds });
              return await reply.promise;
            } finally { pending.delete(callId); }
          },
        });
        const done = handle.done.then(async outcome => {
          await mirror();
          return outcome;
        }).finally(() => {
          clearTimeout(previewTimer);
          contexts.delete(run.contextKey);
          for (const reply of pending.values()) reply.reject(new Error("Pi operation ended"));
        });
        return { cwd, done, commands: handle.commands, template: handle.template, inject: message => handle.inject(message), abort: () => handle.abort(),
          async toolResult(callId: string, result: ToolResult) {
            const digest = digestOf(result), replay = delivered.get(callId);
            if (replay === digest) return;
            const reply = pending.get(callId);
            if (replay || !reply) throw new ProviderError("conflict", "Tool result does not match a pending call");
            delivered.set(callId, digest);
            if ("error" in result) reply.reject(new Error(result.error));
            else reply.resolve(result.output);
          },
        };
      } catch (error) {
        contexts.delete(run.contextKey);
        throw error;
      }
    },
  };
}
