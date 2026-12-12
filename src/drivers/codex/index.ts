import { createHash, randomUUID } from "node:crypto";
import { access, writeFile } from "node:fs/promises";
import { constants } from "node:fs";
import { hostname, platform } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { processCapability } from "../../../internal/process/packages/process/src/index";
import { providerModelsV1, type ProviderEvents } from "../../../internal/contracts/src/steward/index";
import { z } from "zod";
import type { AgentDriver, RemoteOutcome, RemoteRun } from "../../driver";
import { ProviderError } from "../../shell/operations";
import { localContext, localProcessLauncher } from "../../transport/local";
import { createNativeTurnBridge, type TurnCallbacks } from "../../shell/native-turn";
import { remoteTurnCallbacks } from "../../transport/remote-turn";
import { approvalItem, answerCodexRequest } from "./approvals";
import { codexRpc } from "./rpc";

const thread = z.object({ id: z.uuid() });
const turn = z.object({ id: z.string(), status: z.enum(["completed", "interrupted", "failed", "inProgress"]) });
const threadEvent = z.object({ threadId: z.string() });
const turnEvent = threadEvent.extend({ turn });
const deltaEvent = threadEvent.extend({ turnId: z.string(), itemId: z.string(), delta: z.string() });
const itemEvent = threadEvent.extend({ turnId: z.string(), item: z.object({ type: z.string(), id: z.string(), text: z.string().optional(),
  content: z.unknown().optional(), summary: z.unknown().optional(),
}) });
const userContent = z.array(z.object({ type: z.string(), text: z.string().optional() }));
const reasoningSummary = z.array(z.string());
const effort = z.string().regex(/^[a-z][a-z0-9_-]{0,63}$/);
const catalog = z.object({
  nextCursor: z.string().nullable(), data: z.array(z.object({
    model: z.string(), displayName: z.string(), isDefault: z.boolean(), hidden: z.boolean(),
    defaultReasoningEffort: z.string(), supportedReasoningEfforts: z.array(z.object({ reasoningEffort: z.string() })),
  })),
});
const turnInput = (text: string, images: RemoteRun["images"] = []) => [
  { type: "text", text, text_elements: [] },
  ...images.map(({ mime, base64 }) => ({ type: "image", url: `data:${mime};base64,${base64}` })),
];
const unsupported = async () => { throw new ProviderError("forbidden", "Codex has no pending remote Chrona tool call"); };
const pluginId = "chrona-turn@chrona-local";
const hook = z.object({ pluginId: z.string().nullable(), eventName: z.string(), enabled: z.boolean(), trustStatus: z.string(), command: z.string().nullable() });
const hookList = z.object({ data: z.array(z.object({ hooks: z.array(hook) })) });
const mcpList = z.object({ data: z.array(z.object({ name: z.string(), pluginId: z.string().nullish(), toolsError: z.string().nullish(), tools: z.record(z.string(), z.unknown()) })) });
const pluginError = "Install and enable Chrona turn plugin 1.0.0 (chrona-turn@chrona-local) for this Codex service profile, then trust its UserPromptSubmit hook in /hooks.";
const stoppedError = "Codex turn stop is unconfirmed";
const resumeError = "Codex could not load this native session. Start a new conversation.";
function unavailable(error: string): Awaited<ReturnType<AgentDriver["startSession"]>> {
  const outcome: RemoteOutcome = { outcome: "unavailable", sessionId: null, error };
  const inactive = async () => { throw new ProviderError("conflict", "Codex turn is inactive"); };
  return { done: Promise.resolve(outcome), inject: inactive, abort: inactive, toolResult: unsupported };
}

export function createCodexDriver({ command, workspace, receipts, helperPath }: {
  command: string; workspace: string; receipts: string; helperPath?: string;
}) {
  const contexts = new Set<string>();
  type Connection = { rpc: ReturnType<typeof codexRpc>; bridge: ReturnType<typeof createNativeTurnBridge>; sessionId?: string;
    launchId: string; cwd: string; interactions: boolean; previousTurnId?: string; receive?: (method: string, raw: unknown) => void;
    answer?: (method: string, raw: unknown, signal: AbortSignal) => Promise<object | undefined>;
    idle?: ReturnType<typeof setTimeout> };
  const parked = new Map<string, Connection>();
  const args = ["app-server", "--listen", "stdio://", "--disable", "multi_agent_v2", "--disable", "skill_mcp_dependency_install",
    "-c", "mcp_servers={}", "-c", 'web_search="disabled"'];
  const nativeArgs = ["--enable", "hooks", "--enable", "plugins", "--enable", "plugin_hooks",
    "-c", "thread_unload_delay_secs=0", "-c", 'shell_environment_policy.exclude=["CHRONA_NATIVE_BRIDGE_*"]'];
  async function close(connection: Connection) {
    clearTimeout(connection.idle);
    connection.bridge.close();
    await connection.rpc.stop();
  }
  async function assertPlugin(rpc: Connection["rpc"], threadId?: string) {
    const list = hookList.parse(await rpc.request("hooks/list", threadId ? { threadId } : { cwds: [] }));
    const enabled = list.data.flatMap(data => data.hooks).some(entry => entry.pluginId === pluginId && entry.eventName === "userPromptSubmit" &&
      entry.enabled && entry.trustStatus === "trusted" && entry.command?.replaceAll("\\", "/").endsWith('/chrona-turn/1.0.0/bridge.mjs" codex'));
    if (!enabled) throw new ProviderError("conflict", pluginError);
  }
  async function assertCatalog(rpc: Connection["rpc"], tools: RemoteRun["tools"]) {
    const list = mcpList.parse(await rpc.request("mcpServerStatus/list", {}));
    const server = list.data.find(entry => entry.pluginId === pluginId && entry.name === "chrona");
    if (!server || server.toolsError || Object.keys(server.tools).length !== tools.length || tools.some(tool => !Object.hasOwn(server.tools, tool.name))) {
      throw new ProviderError("conflict", "Codex could not load the current Chrona tool catalog. Check the native Chrona plugin and Node.js executable.");
    }
  }
  const options = { helperPath, env: Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    !key.startsWith("CHRONA_IPC_") && key !== "CHRONA_REMOTE_TOKEN")) };
  async function inspect(method: string, params: object) {
    const launcher = localProcessLauncher(receipts, randomUUID());
    const rpc = codexRpc(launcher.launch(command, args, { ...options, cwd: workspace }, false), () => undefined);
    try {
      await rpc.initialize();
      return await rpc.request(method, params);
    } finally { await rpc.stop(); }
  }
  const driver = {
    async closeIdle() {
      const connections = [...parked.values()];
      parked.clear();
      await Promise.all(connections.map(close));
    },
    async health() {
      const capability = processCapability(options);
      const executableError = await access(command, constants.X_OK).then(() => null, error => `Codex executable is unavailable (${error.code ?? "unknown"})`);
      const error = capability.reason ?? executableError;
      return { name: "Codex", supportsRunModel: true, complete: false, available: capability.available && error === null, sandboxed: true,
        error, hostname: hostname(), platform: platform(), workspaceRoot: workspace, beforeAgentStart: true as const };
    },
    async listModels(cursor) {
      const result = catalog.parse(await inspect("model/list", { limit: 100, cursor }));
      const models = result.data.filter(model => !model.hidden);
      return providerModelsV1.parse({
        defaultModel: models.find(model => model.isDefault)?.model ?? null,
        nextCursor: result.nextCursor,
        models: models.map(model => ({ id: model.model, label: model.displayName,
          effort: model.supportedReasoningEfforts.length ? {
            options: model.supportedReasoningEfforts.map(option => option.reasoningEffort), default: model.defaultReasoningEffort,
          } : null })),
      });
    },
    async recoverStop(id) {
      const evidence = await localProcessLauncher(receipts, id).reconcile();
      if (!evidence) return null;
      return { outcome: "failed", sessionId: null, error: evidence === "never_started" ? "Host restarted before Codex launched"
        : "Host restarted. Codex descendants are confirmed stopped; the previous turn outcome is unknown." };
    },
    async startSession(run: RemoteRun, emit: Parameters<AgentDriver["startSession"]>[1],
      beforeLaunch: Parameters<AgentDriver["startSession"]>[2], restriction?: Parameters<AgentDriver["startSession"]>[3],
      ask?: ProviderEvents["question"], callbacks?: TurnCallbacks) {
      if (restriction) return unavailable("Codex does not support restricted Chrona delegation");
      const remote = callbacks ? undefined : remoteTurnCallbacks(emit);
      const turnCallbacks = callbacks ?? remote!.callbacks;
      if (contexts.has(run.contextKey)) return unavailable("Codex context is already running");
      contexts.add(run.contextKey);
      let sessionId = run.sessionId;
      let cwd: string;
      let launching = false;
      let connection!: Connection;
      let rpc: Connection["rpc"];
      let reused = false;
      let turnId: string | undefined;
      let aborting = false;
      let expired = false;
      let abortRequest: Promise<void> | undefined;
      let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
      let park = false;
      let startingTurn = false;
      let finishedTurn = false;
      const approvalItems = new Map<string, z.infer<typeof approvalItem>>();
      let partialId = "";
      let partial = "";
      let summaryIndex = 0;
      const completed = Promise.withResolvers<z.infer<typeof turn>>();
      const unloaded = Promise.withResolvers<void>();
      const deadline = run.deadline ? Date.parse(run.deadline) : Infinity;
      const cancelled = () => Date.now() >= deadline ? "timed_out" : "failed";
      const associate = (id: string) => {
        if (!startingTurn || finishedTurn || id === connection.previousTurnId) return false;
        return (turnId ??= id) === id;
      };
      try {
        const context = await localContext(workspace, run.contextKey);
        cwd = run.cwd ?? context.cwd;
        if (sessionId) {
          const id = thread.safeParse({ id: sessionId });
          if (!id.success) throw new ProviderError("invalid", "Invalid Codex thread identifier");
          try { await access(join(context.sessionDir, `codex-${id.data.id}`)); }
          catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
            throw new ProviderError("forbidden", resumeError);
          }
        }
        if (Date.now() >= deadline) throw new ProviderError("conflict", "Codex deadline elapsed before launch");
        const prior = parked.get(run.contextKey);
        if (prior) {
          parked.delete(run.contextKey);
          clearTimeout(prior.idle);
          if (prior.sessionId === sessionId && prior.cwd === cwd && prior.interactions === Boolean(ask)) {
            connection = prior;
            reused = true;
          } else await close(prior);
        }
        beforeLaunch(reused ? connection!.launchId : undefined);
        launching = true;
        if (!reused) {
          const launcher = localProcessLauncher(receipts, run.operationId);
          const bridge = createNativeTurnBridge();
          const launchArgs = [...args, ...nativeArgs, ...(ask ? ["--enable", "request_permissions_tool", "--enable", "default_mode_request_user_input"] : [])];
          try {
            rpc = codexRpc(launcher.launch(command, launchArgs, { ...options, cwd, env: { ...options.env, ...bridge.env } }),
              (method, raw) => connection.receive?.(method, raw),
              (method, raw, signal) => connection.answer?.(method, raw, signal) ?? Promise.resolve(undefined));
            connection = { rpc, bridge, launchId: run.operationId, cwd, interactions: Boolean(ask) };
          } catch (error) { bridge.close(); throw error; }
        }
        rpc = connection!.rpc;
        connection!.bridge.bind(run.tools, { ...turnCallbacks, instructions: async () => [run.systemPrompt,
          ...(callbacks || run.beforeAgentStart ? await turnCallbacks.instructions() : [])].filter(Boolean) });
        connection!.receive = (method, raw) => {
          if (threadEvent.safeParse(raw).data?.threadId !== sessionId) return;
          if (method === "thread/closed") {
            unloaded.resolve();
          } else if (method === "serverRequest/resolved") {
            const resolved = z.object({ requestId: z.union([z.number(), z.string()]) }).safeParse(raw);
            if (resolved.success) rpc.dismissRequest(resolved.data.requestId);
          } else if (method === "turn/started" || method === "turn/completed") {
            if (!startingTurn) return;
            const { turn: active } = turnEvent.parse(raw);
            if (associate(active.id) && method === "turn/completed") {
              finishedTurn = true;
              connection.bridge.revoke();
              remote?.revoke();
              rpc.dismissRequests();
              completed.resolve(active);
            }
          } else if (method === "item/started" && ask && startingTurn && !finishedTurn) {
            const event = z.object({ turnId: z.string(), item: approvalItem }).safeParse(raw);
            if (event.success && associate(event.data.turnId)) {
              const { item } = event.data;
              if (approvalItems.size >= 50) approvalItems.delete(approvalItems.keys().next().value!);
              approvalItems.set(item.id, item);
            }
          } else if (method === "item/agentMessage/delta" || method === "item/reasoning/summaryTextDelta") {
            const thinking = method === "item/reasoning/summaryTextDelta";
            const event = deltaEvent.extend({ summaryIndex: z.number().int().nonnegative().default(0) }).parse(raw);
            if (!associate(event.turnId)) return;
            if (partialId !== event.itemId) partial = "";
            else if (thinking && event.summaryIndex !== summaryIndex) partial += "\n\n";
            partialId = event.itemId;
            summaryIndex = event.summaryIndex;
            partial += event.delta;
            emit({ kind: "live_partial", text: partial, ...(thinking ? { thinking: true } : {}) });
          } else if (method === "item/completed") {
            const { item, turnId: id } = itemEvent.parse(raw);
            if (!associate(id)) return;
            approvalItems.delete(item.id);
            const identity = `codex:${item.id}`;
            const at = new Date().toISOString();
            if (item.type === "userMessage") {
              const content = userContent.safeParse(item.content).data;
              const text = content?.filter(part => part.type === "text").map(part => part.text ?? "").join("\n");
              if (text) emit({ kind: "transcript_item", item: { id: identity, kind: "user", at, inputDigest: createHash("sha256").update(text).digest("hex") } });
              return;
            }
            if (partialId === item.id) {
              partialId = partial = "";
              emit({ kind: "live_partial", text: "" });
            }
            if (item.type === "reasoning") {
              const summary = reasoningSummary.safeParse(item.summary).data?.join("\n\n");
              if (summary?.trim()) emit({ kind: "transcript_item", item: { id: identity, messageId: identity, kind: "text", at, text: summary, thinking: true } });
            } else if (item.type === "agentMessage" && item.text !== undefined) {
              emit({ kind: "transcript_item", item: { id: identity, messageId: identity, kind: "text", text: item.text, at } });
            }
          }
        };
        connection!.answer = ask && ((method, raw, signal) => {
          const event = z.object({ threadId: z.string(), turnId: z.string() }).safeParse(raw);
          if (!startingTurn || aborting || finishedTurn || !event.success || event.data.threadId !== sessionId || event.data.turnId !== turnId) {
            return Promise.resolve(undefined);
          }
          return answerCodexRequest(method, raw, approvalItems, ask, signal, deadline);
        });
      } catch (error) {
        if (connection!) await close(connection);
        contexts.delete(run.contextKey);
        if (!launching && error instanceof ProviderError) return unavailable(error.message);
        throw error;
      }
      const ready = (async () => {
        if (!reused) await rpc.initialize(true);
        else {
          // A loaded thread keeps its old MCP tool catalog through an app-server reload.
          const { status } = z.object({ status: z.enum(["unsubscribed", "notLoaded", "notSubscribed"]) })
            .parse(await rpc.request("thread/unsubscribe", { threadId: sessionId }));
          if (status !== "notLoaded") await Promise.race([unloaded.promise, rpc.failure, delay(5000, undefined, { ref: false }).then(() => {
            throw new Error("Codex did not unload the idle thread for continuation");
          })]);
          await rpc.request("config/mcpServer/reload", {});
        }
        await assertPlugin(rpc);
        await assertCatalog(rpc, run.tools);
        const config = { cwd, model: run.model, sandbox: "workspace-write", approvalPolicy: ask ? "on-request" : "never",
          ...(ask ? { approvalsReviewer: "user" } : {}) };
        const reply = sessionId ? await rpc.request("thread/resume", { ...config, threadId: sessionId, excludeTurns: true }).catch(cause => {
          throw new Error(resumeError, { cause });
        }) : await rpc.request("thread/start", config);
        const id = z.object({ thread }).parse(reply).thread.id;
        if (sessionId && sessionId !== id) throw new Error(resumeError);
        if (!sessionId) await writeFile(join(workspace, "contexts", run.contextKey, "sessions", `codex-${id}`), "", { mode: 0o600 });
        sessionId = id;
        connection.sessionId = id;
        await assertPlugin(rpc, id);
        if (aborting || expired) throw new Error("Codex turn cancelled before start");
        const selectedEffort = effort.optional().parse(run.providerOptions?.thinking);
        startingTurn = true;
        const result = z.object({ turn }).parse(await rpc.request("turn/start", { threadId: id, input: turnInput(run.prompt, run.images), model: run.model, effort: selectedEffort }));
        if (result.turn.id === connection.previousTurnId || (turnId ??= result.turn.id) !== result.turn.id) {
          throw new Error("Codex started an unexpected turn");
        }
        return { threadId: id, turnId: result.turn.id };
      })();
      const done = (async (): Promise<RemoteOutcome> => {
        try {
          await ready;
          const result = await Promise.race([completed.promise, rpc.failure]);
          park = aborting && !expired && result.status === "interrupted";
          return result.status === "completed" ? { outcome: "finished", sessionId, error: null }
            : { outcome: cancelled(), sessionId, error: result.status === "interrupted" ? "Codex turn interrupted" : "Codex turn failed",
              ...(park ? { stopEvidence: "turn_cancelled" as const } : {}) };
        } catch (error) {
          return { outcome: aborting || Date.now() >= deadline ? cancelled() : error instanceof ProviderError ? "unavailable" : "failed", sessionId,
            error: error instanceof Error ? error.message : "Codex session failed" };
        } finally {
          clearTimeout(deadlineTimer);
          connection.bridge.revoke();
          remote?.revoke();
          connection.receive = connection.answer = undefined;
          try {
            if (park) {
              connection.previousTurnId = turnId;
              parked.set(run.contextKey, connection);
              connection.idle = setTimeout(() => {
                if (parked.get(run.contextKey) !== connection) return;
                parked.delete(run.contextKey);
                void close(connection).catch(error => console.error(JSON.stringify({ component: "codex-driver", event: "idle_close_failed", error: String(error) })));
              }, 120_000);
              connection.idle.unref();
            } else await close(connection);
          } finally { contexts.delete(run.contextKey); }
        }
      })();
      deadlineTimer = deadline < Infinity ? setTimeout(() => {
        expired = true;
        void close(connection).catch(error => console.error(JSON.stringify({ component: "codex-driver", event: "deadline_stop_failed", error: String(error) })));
      }, Math.min(2_147_483_647, Math.max(1, deadline - Date.now()))) : undefined;
      return { cwd, done, toolResult: remote?.toolResult ?? unsupported,
        async inject(message) {
          const { threadId, turnId } = await ready;
          if (aborting) throw new ProviderError("conflict", "Codex turn is stopping");
          await rpc.request("turn/steer", { threadId, expectedTurnId: turnId, input: turnInput(message) });
        },
        abort() {
          return abortRequest ??= (async () => {
            aborting = true;
            connection.bridge.revoke();
            remote?.revoke();
            rpc.dismissRequests();
            if (!startingTurn) { await done; return; }
            try {
              const { threadId, turnId } = await ready;
              if (!finishedTurn) await rpc.request("turn/interrupt", { threadId, turnId });
              const outcome = await Promise.race([completed.promise, delay(5000, undefined, { ref: false })]);
              if (!outcome) throw new Error(stoppedError);
              await done;
            } catch (error) {
              console.error(JSON.stringify({ component: "codex-driver", event: "interrupt_failed", error: String(error) }));
              throw new ProviderError("unknown", stoppedError);
            }
          })();
        },
      };
    },
  } satisfies AgentDriver;
  return { ...driver, async authenticated() {
    const result = z.object({ account: z.object({}).nullable(), requiresOpenaiAuth: z.boolean() })
      .parse(await inspect("account/read", { refreshToken: false }));
    return result.account !== null || !result.requiresOpenaiAuth;
  } };
}
