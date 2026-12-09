import { randomUUID } from "node:crypto";
import { access, writeFile } from "node:fs/promises";
import { constants } from "node:fs";
import { hostname, platform } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { processCapability } from "@chrona/process";
import { providerModelsV1 } from "@chrona/contracts/steward";
import { z } from "zod";
import type { AgentDriver, RemoteOutcome } from "../../driver";
import { ProviderError } from "../../shell/operations";
import { localContext, localProcessLauncher } from "../../transport/local";
import { codexRpc } from "./rpc";

const thread = z.object({ id: z.uuid() });
const turn = z.object({ id: z.string(), status: z.enum(["completed", "interrupted", "failed", "inProgress"]) });
const threadEvent = z.object({ threadId: z.string() });
const turnEvent = threadEvent.extend({ turn });
const deltaEvent = threadEvent.extend({ turnId: z.string(), itemId: z.string(), delta: z.string() });
const itemEvent = threadEvent.extend({ turnId: z.string(), item: z.object({ type: z.string(), id: z.string(), text: z.string().optional() }) });
const effort = z.string().regex(/^[a-z][a-z0-9_-]{0,63}$/);
const catalog = z.object({
  nextCursor: z.string().nullable(), data: z.array(z.object({
    model: z.string(), displayName: z.string(), isDefault: z.boolean(), hidden: z.boolean(),
    defaultReasoningEffort: z.string(), supportedReasoningEfforts: z.array(z.object({ reasoningEffort: z.string() })),
  })),
});
const textInput = (text: string) => [{ type: "text", text, text_elements: [] }];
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
  const driver: AgentDriver = {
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
    async startSession(run, emit, beforeLaunch, restriction) {
      if (restriction || run.beforeAgentStart || run.images?.length || run.tools.length) {
        return unavailable("Codex supports text conversations without Chrona tools");
      }
      if (contexts.has(run.contextKey)) return unavailable("Codex context is already running");
      contexts.add(run.contextKey);
      let sessionId = run.sessionId;
      let cwd: string;
      let launching = false;
      let rpc: ReturnType<typeof codexRpc>;
      let turnId: string | undefined;
      let aborting = false;
      let partialId = "";
      let partial = "";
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
        rpc = codexRpc(launcher.launch(command, args, { ...options, cwd,
          ...(deadline < Infinity ? { timeoutMs: Math.min(2_147_483_647, Math.max(1, deadline - Date.now())) } : {}),
        }), (method, raw) => {
          if (threadEvent.safeParse(raw).data?.threadId !== sessionId) return;
          if (method === "turn/started" || method === "turn/completed") {
            const { turn: active } = turnEvent.parse(raw);
            if (associate(active.id) && method === "turn/completed") completed.resolve(active);
          } else if (method === "item/agentMessage/delta") {
            const event = deltaEvent.parse(raw);
            if (!associate(event.turnId)) return;
            partial = (partialId === event.itemId ? partial : "") + event.delta;
            partialId = event.itemId;
            emit({ kind: "live_partial", text: partial });
          } else if (method === "item/completed") {
            const { item, turnId: id } = itemEvent.parse(raw);
            if (!associate(id) || item.type !== "agentMessage" || item.text === undefined) return;
            emit({ kind: "transcript_item", item: { id: `codex:${item.id}`, kind: "text", text: item.text, at: new Date().toISOString() } });
            if (partialId === item.id) {
              partialId = partial = "";
              emit({ kind: "live_partial", text: "" });
            }
          }
        });
      } catch (error) {
        contexts.delete(run.contextKey);
        if (!launching && error instanceof ProviderError) return unavailable(error.message);
        throw error;
      }
      const ready = (async () => {
        await rpc.initialize();
        const config = { cwd, model: run.model, sandbox: "read-only", approvalPolicy: "never", developerInstructions: run.systemPrompt };
        const reply = await rpc.request(sessionId ? "thread/resume" : "thread/start", sessionId
          ? { ...config, threadId: sessionId, excludeTurns: true } : config);
        const id = z.object({ thread }).parse(reply).thread.id;
        if (sessionId && sessionId !== id) throw new Error("Codex resumed an unexpected thread");
        if (!sessionId) await writeFile(join(workspace, "contexts", run.contextKey, "sessions", `codex-${id}`), "", { mode: 0o600 });
        sessionId = id;
        if (aborting) throw new Error("Codex turn cancelled before start");
        const selectedEffort = effort.optional().parse(run.providerOptions?.thinking);
        const result = z.object({ turn }).parse(await rpc.request("turn/start", { threadId: id, input: textInput(run.prompt), effort: selectedEffort }));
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
          await rpc.request("turn/steer", { threadId, expectedTurnId: turnId, input: textInput(message) });
        },
        async abort() {
          if (aborting) return;
          aborting = true;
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
  };
  return { ...driver, async authenticated() {
    const result = z.object({ account: z.object({}).nullable(), requiresOpenaiAuth: z.boolean() })
      .parse(await inspect("account/read", { refreshToken: false }));
    return result.account !== null || !result.requiresOpenaiAuth;
  } };
}
