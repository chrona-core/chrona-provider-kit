import type { ProviderEvents, ProviderQuestion } from "../../../internal/contracts/src/steward/index";
import { z } from "zod";

const text = z.string().nullish();
export const approvalItem = z.object({ id: z.string(), type: z.enum(["commandExecution", "fileChange"]), command: text, cwd: text,
  changes: z.array(z.object({ path: z.string(), kind: z.json().optional() })).optional() });
const context = z.object({ itemId: z.string(), reason: text, cwd: text });
const commandRequest = context.extend({ command: text, availableDecisions: z.array(z.unknown()).nullish(),
  networkApprovalContext: z.object({ host: z.string().min(1), protocol: z.string().min(1) }).nullish(), additionalPermissions: z.json().optional() });
const fileRequest = context.extend({ grantRoot: text });
const permissionsRequest = context.extend({ permissions: z.strictObject({ network: z.json().optional(), fileSystem: z.json().optional() }) });
const inputRequest = z.object({ autoResolutionMs: z.number().int().nonnegative().nullish(),
  questions: z.array(z.object({ id: z.string().min(1), header: z.string(), question: z.string(), isSecret: z.boolean().optional(),
    isOther: z.boolean().optional(), options: z.array(z.object({ label: z.string(), description: z.string() })).max(30).nullish() })).min(1).max(30) });

type ApprovalItem = z.infer<typeof approvalItem>;
const details = (...parts: (string | null | undefined)[]) => parts.filter(Boolean).join("\n");
const json = (value: unknown) => value == null ? undefined : JSON.stringify(value);

export async function answerCodexRequest(method: string, raw: unknown, items: ReadonlyMap<string, ApprovalItem>,
  ask: ProviderEvents["question"], signal: AbortSignal, deadline: number) {
  async function question(value: Omit<ProviderQuestion, "timeoutMs">, expires = deadline) {
    const timeoutMs = Math.min(300_000, expires - Date.now());
    if (signal.aborted || timeoutMs <= 0 || value.title.length > 200 || value.message.length > 2000 ||
      value.options.length > 30 || value.options.some(option => option.length > 300)) {
      return { decision: "cancel" } as const;
    }
    try {
      const answer = await ask({ ...value, timeoutMs }, signal);
      return signal.aborted || Date.now() >= expires ? { decision: "cancel" } as const : answer;
    } catch {
      return { decision: "cancel" } as const;
    }
  }
  async function approval(title: string, message: string, available?: unknown[] | null) {
    const choices = ([["accept", "Allow once"], ["decline", "Deny"], ["cancel", "Stop turn"]] as const)
      .filter(([decision]) => !available || available.includes(decision));
    if (!message || !choices.length) return { decision: "cancel" };
    const answer = await question({ method: "select", title, message, options: choices.map(([, label]) => label) });
    const choice = answer.decision === "submit" && typeof answer.value === "number" ? choices[answer.value] : undefined;
    return { decision: choice?.[0] ?? "cancel" };
  }
  switch (method) {
    case "item/commandExecution/requestApproval": {
      const parsed = commandRequest.safeParse(raw);
      if (!parsed.success) return { decision: "cancel" };
      const { itemId, networkApprovalContext: network, command, cwd, reason, availableDecisions, additionalPermissions } = parsed.data;
      const item = items.get(itemId);
      const preview = network ? `${network.protocol} ${network.host}` : command ?? (item?.type === "commandExecution" ? item.command : undefined);
      return approval(network ? "Codex network access" : "Codex command approval",
        preview ? details(preview, cwd ?? item?.cwd, json(additionalPermissions), reason) : "", availableDecisions);
    }
    case "item/fileChange/requestApproval": {
      const parsed = fileRequest.safeParse(raw);
      if (!parsed.success) return { decision: "cancel" };
      const { itemId, grantRoot, reason } = parsed.data;
      const item = items.get(itemId);
      const changes = item?.type === "fileChange" ? item.changes?.map(change => details(change.path, json(change.kind))).join("\n") : undefined;
      return approval("Codex file change approval", changes || grantRoot ? details(changes, grantRoot && `Write access: ${grantRoot}`, reason) : "");
    }
    case "item/permissions/requestApproval": {
      const parsed = permissionsRequest.safeParse(raw);
      if (!parsed.success) return { permissions: {}, scope: "turn" };
      const { permissions, cwd, reason } = parsed.data;
      const answer = await question({ method: "confirm", title: "Codex additional permissions", message: details(json(permissions), cwd, reason), options: [] });
      return { permissions: answer.decision === "submit" && answer.value === true ? permissions : {}, scope: "turn" };
    }
    case "item/tool/requestUserInput": {
      const parsed = inputRequest.safeParse(raw);
      if (!parsed.success || parsed.data.questions.some(input => input.isSecret)) return { answers: {} };
      const { autoResolutionMs, questions } = parsed.data;
      const expires = Math.min(deadline, Date.now() + Math.min(300_000, autoResolutionMs ?? Infinity));
      const answers = new Map<string, { answers: string[] }>();
      if (new Set(questions.map(input => input.id)).size !== questions.length) return { answers: {} };
      for (const input of questions) {
        const options = input.options ?? [];
        const title = input.header || "Codex needs your input";
        const answer = await question({ method: options.length ? "select" : "input", title, message: input.question,
          options: options.map(option => details(option.label, option.description)).concat(input.isOther && options.length ? ["Other…"] : []) }, expires);
        if (answer.decision !== "submit") break;
        let selected = typeof answer.value === "number" ? options[answer.value]?.label : answer.value;
        if (input.isOther && options.length && answer.value === options.length) {
          const other = await question({ method: "input", title, message: input.question, options: [] }, expires);
          if (other.decision !== "submit" || typeof other.value !== "string") break;
          selected = other.value;
        }
        if (typeof selected !== "string") break;
        answers.set(input.id, { answers: [selected] });
      }
      return { answers: Object.fromEntries(answers) };
    }
  }
}
