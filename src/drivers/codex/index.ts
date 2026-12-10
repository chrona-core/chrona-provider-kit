import { createHash, randomUUID } from "node:crypto";
import { access, writeFile } from "node:fs/promises";
import { constants } from "node:fs";
import { hostname, platform } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { processCapability } from "@chrona/process";
import { providerModelsV1, type ProviderEvents } from "@chrona/contracts/steward";
import { z } from "zod";
import type { AgentDriver, RemoteOutcome, RemoteRun } from "../../driver";
import { ProviderError } from "../../shell/operations";
import { localContext, localProcessLauncher } from "../../transport/local";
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
const unsupported = async () => { throw new ProviderError("forbidden", "Codex does not accept Chrona tool results"); };
function unavailable(error: string): Awaited<ReturnType<AgentDriver["startSession"]>> {
  const outcome: RemoteOutcome = { outcome: "unavailable", sessionId: null, error };
  const inactive = async () => { throw new ProviderError("conflict", "Codex turn is inactive"); };
  return { done: Promise.resolve(outcome), inject: inactive, abort: inactive, toolResult: unsupported };
}

export function createCodexDriver({ command, workspace, receipts, helperPath }: {
  command: string; workspace: string; receipts: string; helperPath?: string;
}) {
  const contexts = new Set<string>();
  const args = ["app-server", "--listen", "stdio://", "--disable", "hooks", "--disable", "plugins",
    "--disable", "multi_agent_v2", "--disable", "skill_mcp_dependency_install", "-c", "mcp_servers={}", "-c", 'web_search="disabled"'];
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
    async health() {
      const capability = processCapability(options);
      const executableError = await access(command, constants.X_OK).then(() => null, error => `Codex executable is unavailable (${error.code ?? "unknown"})`);
      const error = capability.reason ?? executableError;
      return { name: "Codex", supportsRunModel: true, complete: false, available: capability.available && error === null, sandboxed: true,
        error, hostname: hostname(), platform: platform(), workspaceRoot: workspace };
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
      beforeLaunch: Parameters<AgentDriver["startSession"]>[2], restriction?: Parameters<AgentDriver["startSession"]>[3], ask?: ProviderEvents["question"]) {
      if (restriction || run.beforeAgentStart || run.tools.length) {
        return unavailable("Codex conversations do not support Chrona tools");
      }
      if (contexts.has(run.contextKey)) return unavailable("Codex context is already running");
      contexts.add(run.contextKey);
      let sessionId = run.sessionId;
      let cwd: string;
      let launching = false;
      let rpc: ReturnType<typeof codexRpc>;
      let turnId: string | undefined;
      let aborting = false;
      let startingTurn = false;
      let finishedTurn = false;
      const approvalItems = new Map<string, z.infer<typeof approvalItem>>();
      let partialId = "";
      let partial = "";
      let summaryIndex = 0;
      const completed = Promise.withResolvers<z.infer<typeof turn>>();
      const deadline = run.deadline ? Date.parse(run.deadline) : Infinity;
      const cancelled = () => Date.now() >= deadline ? "timed_out" : "failed";
      const associate = (id: string) => (turnId ??= id) === id;
      try {
        const context = await localContext(workspace, run.contextKey);
        cwd = run.cwd ?? context.cwd;
        if (sessionId) {
          const id = thread.safeParse({ id: sessionId });
          if (!id.success) throw new ProviderError("invalid", "Invalid Codex thread identifier");
          try { await access(join(context.sessionDir, `codex-${id.data.id}`)); }
          catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
            throw new ProviderError("forbidden", "Codex thread does not belong to this conversation");
          }
        }
        if (Date.now() >= deadline) throw new ProviderError("conflict", "Codex deadline elapsed before launch");
        const launcher = localProcessLauncher(receipts, run.operationId);
        beforeLaunch();
        launching = true;
        const launchArgs = ask ? [...args, "--enable", "request_permissions_tool", "--enable", "default_mode_request_user_input"] : args;
        rpc = codexRpc(launcher.launch(command, launchArgs, { ...options, cwd,
          ...(deadline < Infinity ? { timeoutMs: Math.min(2_147_483_647, Math.max(1, deadline - Date.now())) } : {}),
        }), (method, raw) => {
          if (threadEvent.safeParse(raw).data?.threadId !== sessionId) return;
          if (method === "serverRequest/resolved") {
            const resolved = z.object({ requestId: z.union([z.number(), z.string()]) }).safeParse(raw);
            if (resolved.success) rpc.dismissRequest(resolved.data.requestId);
          } else if (method === "turn/started" || method === "turn/completed") {
            if (!startingTurn) return;
            const { turn: active } = turnEvent.parse(raw);
            if (associate(active.id) && method === "turn/completed") {
              finishedTurn = true;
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
        }, ask && ((method, raw, signal) => {
          const event = z.object({ threadId: z.string(), turnId: z.string() }).safeParse(raw);
          if (!startingTurn || aborting || finishedTurn || !event.success || event.data.threadId !== sessionId || event.data.turnId !== turnId) {
            return Promise.resolve(undefined);
          }
          return answerCodexRequest(method, raw, approvalItems, ask, signal, deadline);
        }));
      } catch (error) {
        contexts.delete(run.contextKey);
        if (!launching && error instanceof ProviderError) return unavailable(error.message);
        throw error;
      }
      const ready = (async () => {
        await rpc.initialize();
        const config = { cwd, model: run.model, sandbox: "workspace-write", approvalPolicy: ask ? "on-request" : "never",
          ...(ask ? { approvalsReviewer: "user" } : {}), developerInstructions: run.systemPrompt };
        const reply = await rpc.request(sessionId ? "thread/resume" : "thread/start", sessionId
          ? { ...config, threadId: sessionId, excludeTurns: true } : config);
        const id = z.object({ thread }).parse(reply).thread.id;
        if (sessionId && sessionId !== id) throw new Error("Codex resumed an unexpected thread");
        if (!sessionId) await writeFile(join(workspace, "contexts", run.contextKey, "sessions", `codex-${id}`), "", { mode: 0o600 });
        sessionId = id;
        if (aborting) throw new Error("Codex turn cancelled before start");
        const selectedEffort = effort.optional().parse(run.providerOptions?.thinking);
        startingTurn = true;
        const result = z.object({ turn }).parse(await rpc.request("turn/start", { threadId: id, input: turnInput(run.prompt, run.images), effort: selectedEffort }));
        if (!associate(result.turn.id)) throw new Error("Codex started an unexpected turn");
        return { threadId: id, turnId: result.turn.id };
      })();
      const done = (async (): Promise<RemoteOutcome> => {
        try {
          await ready;
          const result = await Promise.race([completed.promise, rpc.failure]);
          return result.status === "completed" ? { outcome: "finished", sessionId, error: null }
            : { outcome: cancelled(), sessionId, error: result.status === "interrupted" ? "Codex turn interrupted" : "Codex turn failed" };
        } catch (error) {
          return { outcome: aborting || Date.now() >= deadline ? cancelled() : "failed", sessionId,
            error: error instanceof Error ? error.message : "Codex session failed" };
        } finally {
          try { await rpc.stop(); } finally { contexts.delete(run.contextKey); }
        }
      })();
      return { cwd, done, toolResult: unsupported,
        async inject(message) {
          const { threadId, turnId } = await ready;
          if (aborting) throw new ProviderError("conflict", "Codex turn is stopping");
          await rpc.request("turn/steer", { threadId, expectedTurnId: turnId, input: turnInput(message) });
        },
        async abort() {
          if (aborting) return;
          aborting = true;
          rpc.dismissRequests();
          try {
            const { threadId, turnId } = await ready;
            await rpc.request("turn/interrupt", { threadId, turnId });
            await Promise.race([completed.promise, delay(2000, undefined, { ref: false })]);
          } catch (error) {
            console.error(JSON.stringify({ component: "codex-driver", event: "interrupt_failed", error: String(error) }));
          } finally { await rpc.stop(); }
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
