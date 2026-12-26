import { previewFailure } from "./preview-bridge";
import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { realpathSync } from "node:fs";
import { isAbsolute, relative, sep } from "node:path";
import { hostname, platform } from "node:os";
import type { DirectoryBrowser } from "./directories";
import { createWorktreeTool, inspectWorkspace, workspaceArgs, worktreeArgs } from "./workspace";
import { describePreviewPath, openPreviewPath, fileReadArgs, previewPathArgs, readBoundedFile, streamPreviewFile } from "./files";
import type { AgentDriver, AgentSession, RemoteEvent } from "../driver";
import { createOperations, digestOf, ProviderError } from "../shell/operations";
import { commandDirectory } from "../shell/commands";
import { redact, redactTranscript } from "../shell/redaction";
import { clipSubagentProjection } from "../../internal/contracts/src/steward/index";
import { directoryArgs, driverLabels, injectInput, operationId, remoteHealth, remoteStart, restrictedStart, sequence, toolResultInput, type RemoteDriver } from "./remote-protocol";

const hash = (text: string) => createHash("sha256").update(text).digest();
const statusCode = { conflict: 409, not_found: 404, unknown: 503, capacity: 429, invalid: 400, forbidden: 403 } as const;
// Chrona admits up to 20 MiB of images. Allow their base64 encoding and the run envelope.
const maxBody = 32 * 1024 * 1024;

type DaemonOptions = { driver: AgentDriver; token: string; journal: string; directories?: DirectoryBrowser;
  driverId?: RemoteDriver; codex?: { driver: AgentDriver; journal: string } };
type RemoteDaemon = { fetch(request: Request): Promise<Response>; maxBody: number; close(): void | Promise<void> };

export function createRemoteDaemon({ driver, token, journal, directories, driverId = "pi", codex }: DaemonOptions): RemoteDaemon {
  const codexDaemon = codex && createRemoteDaemon({ ...codex, token, directories, driverId: "codex" });
  if (!token || /\s/.test(token)) throw new Error("A nonempty Bearer token without whitespace is required");
  const authorization = hash(`Bearer ${token}`);
  const operations = createOperations(journal);
  const workspace = driverId === "pi" && Bun.which("git") ? directories : undefined;
  const worktree = createWorktreeTool(`${journal}.worktrees`, result => {
    if (result.path.includes(token) || result.base.includes(token)) throw new ProviderError("forbidden", "Worktree result contains a transport credential");
  });
  const binding = randomUUID();
  const sessions = new Map<string, { pending: Promise<AgentSession>; launched: boolean; stopping: boolean }>();
  const waiters = new Map<string, Set<() => void>>();
  let closed = false;
  const secrets = [token];
  const report = (event: string, error: unknown) => console.error(JSON.stringify({ component: "remote-agent-daemon", event, error: redact(String(error), secrets) }));
  function notify(id: string) {
    const set = waiters.get(id);
    if (!set) return;
    waiters.delete(id);
    for (const wake of set) wake();
  }
  function waitForEvent(id: string, ms: number, signal?: AbortSignal) {
    if (ms <= 0 || signal?.aborted) return Promise.resolve();
    return new Promise<void>(resolve => {
      let set = waiters.get(id);
      if (!set) { set = new Set(); waiters.set(id, set); }
      const done = () => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", done);
        const current = waiters.get(id);
        current?.delete(done);
        if (current && !current.size) waiters.delete(id);
        resolve();
      };
      const timer = setTimeout(done, ms);
      set.add(done);
      signal?.addEventListener("abort", done, { once: true });
    });
  }
  function record(id: string, event: RemoteEvent) {
    if (event.kind === "tool_call") {
      // Arguments are needed verbatim for delegation. Refuse to persist this call if it contains the daemon credential.
      if (JSON.stringify(event).includes(JSON.stringify(token).slice(1, -1))) throw new ProviderError("invalid", "Tool request contains a transport credential");
    } else if (event.kind === 'session' || event.kind === "transcript_item" || event.kind === "live_partial" || event.kind === "live_tool") {
      event = redactTranscript(event, secrets);
      if (event.kind === "live_tool") {
        event.output = event.output?.slice(0, 24_000);
        event.subagents = event.subagents?.map(clipSubagentProjection);
      } else if (event.kind === "transcript_item" && (event.item.kind === "tool" || event.item.kind === "result") && event.item.subagent) {
        event.item.subagent = clipSubagentProjection(event.item.subagent);
      }
    } else if (event.kind === "settled" && event.outcome.error) {
      event = { ...event, outcome: { ...event.outcome, error: redact(event.outcome.error, secrets) } };
    }
    operations.record(id, event);
    notify(id);
  }
  function activeParent(id: string) {
    const parent = sessions.get(id);
    if (!parent?.launched || parent.stopping || operations.status(id).outcome) {
      throw new ProviderError("forbidden", "Restricted conversation requires a live parent on this daemon");
    }
    return parent;
  }
  async function restrictedCapability() {
    const piVersion = await driver.restrictedConversationVersion?.();
    if (!directories || !piVersion) throw new ProviderError("forbidden", "Restricted conversation is unavailable");
    return { version: 1, piVersion, binding };
  }
  async function start(request: Request, restricted = false) {
    const raw = await body(request);
    const input = restricted ? restrictedStart.parse(raw) : remoteStart.parse(raw);
    const { run, digest } = input;
    const restriction = "restriction" in input ? input.restriction : undefined;
    if (digest !== digestOf(restriction ? { run, restriction } : run)) throw new ProviderError("invalid", "Invalid operation digest");
    const id = run.operationId;
    if (operations.claimed(id, digest)) return Response.json({ operationId: id });
    if (run.cwd && !directories) throw new ProviderError("forbidden", "Custom working directories are unavailable");
    let cwd = run.cwd;
    const parentId = restriction && "parentOperationId" in restriction ? restriction.parentOperationId : undefined;
    const projectRoot = restriction && "projectRoot" in restriction ? restriction.projectRoot : undefined;
    if (restriction) {
      if (!directories || restriction.binding !== binding || parentId === id) {
        throw new ProviderError("forbidden", "Restricted conversation binding changed");
      }
      if (projectRoot !== undefined) {
        if (!cwd || await directories.resolve(projectRoot) !== projectRoot || await directories.resolve(cwd) !== cwd) {
          throw new ProviderError("forbidden", "Restricted project paths must be canonical");
        }
        const delta = relative(projectRoot, cwd);
        if (delta === ".." || delta.startsWith(`..${sep}`) || isAbsolute(delta)) {
          throw new ProviderError("forbidden", "Restricted directory escapes its project root");
        }
      } else if (parentId) {
        const parentCwd = (await activeParent(parentId).pending).cwd;
        if (!parentCwd || await directories.resolve(parentCwd) !== parentCwd || cwd && await directories.resolve(cwd) !== parentCwd) {
          throw new ProviderError("forbidden", "Restricted conversation cannot change the parent directory");
        }
        cwd = parentCwd;
      }
      if (await driver.restrictedConversationVersion?.(true) !== restriction.piVersion) {
        throw new ProviderError("forbidden", "Restricted Pi version is unavailable or changed");
      }
      if (parentId) activeParent(parentId);
    } else if (cwd && directories) cwd = await directories.resolve(cwd);
    const approved = { ...run, cwd };
    if (operations.claim(id, digest)) {
      const argumentsLive = request.headers.get('Chrona-Tool-Arguments') === '1';
      const liveTools = request.headers.get("Chrona-Live-Tools") === "1";
      const entry = { launched: false, stopping: false, pending: Promise.resolve().then(() =>
        driver.startSession(approved, event => {
          if (event.kind === 'session' && request.headers.get('Chrona-Session') !== '1') return;
          if (!argumentsLive) {
            if (event.kind === 'live_tool' && event.draft) return;
            if (event.kind === 'transcript_item' && event.item.kind === 'tool' && event.item.toolPhase) {
              const { toolPhase, ...item } = event.item;
              event = { ...event, item };
            }
          }
          if (liveTools || event.kind !== "live_tool") record(id, event);
        }, launchId => {
          if (restriction) {
            if (parentId) activeParent(parentId);
            if (realpathSync(cwd!) !== cwd || projectRoot && realpathSync(projectRoot) !== projectRoot) {
              throw new ProviderError("forbidden", "Restricted directory changed before launch");
            }
          }
          operations.markLaunched(id, launchId);
          entry.launched = true;
        }, restriction)) };
      sessions.set(id, entry);
      const { pending } = entry;
      void pending.then(session => session.done).then(outcome => {
        if (!closed && !operations.status(id).outcome) record(id, { kind: "settled", outcome });
      }).catch(error => {
        if (closed) return;
        if (operations.cancelPending(id, true)) {
          report("operation_launch_failed", error);
          notify(id);
        } else report("operation_unconfirmed", error);
      }).finally(() => sessions.delete(id));
    }
    return Response.json({ operationId: id });
  }
  async function observe(id: string) {
    const status = operations.status(id);
    if (status.outcome || sessions.has(id)) return status;
    if (operations.cancelPending(id, true)) return operations.status(id);
    if (!driver.recoverStop) return status;
    const outcome = await driver.recoverStop(operations.launchId(id));
    const current = operations.status(id);
    if (!outcome || current.outcome || sessions.has(id)) return current;
    record(id, { kind: "settled", outcome });
    return operations.status(id);
  }
  async function control(request: Request, id: string, action: string) {
    const abort = action === "abort" || action === "abort-restricted";
    if (action === "abort-restricted") operations.status(id);
    const entry = sessions.get(id);
    if (abort && entry) entry.stopping = true;
    if (abort && operations.cancelPending(id)) { notify(id); return Response.json({ requested: true }); }
    const status = await observe(id);
    if (action === "release") { operations.release(id); notify(id); return Response.json({ released: true }); }
    if (abort && status.outcome) {
      if (status.outcome.stopEvidence === "provider_idle") {
        if (!driver.stopIdle) throw new ProviderError("unknown", "Idle process stop is unconfirmed");
        await driver.stopIdle(id, operations.launchId(id));
        operations.confirmIdleStop(id);
      }
      return Response.json({ requested: true });
    }
    const session = await entry?.pending;
    if (!session || status.outcome) throw new ProviderError("unknown", "Operation requires reconciliation");
    if (action === "inject") {
      await session.inject(injectInput.parse(await body(request)).message);
      return Response.json({ accepted: true });
    }
    if (action === "tool-result") {
      const { callId, result } = toolResultInput.parse(await body(request));
      await session.toolResult(callId, result);
      return Response.json({ accepted: true });
    }
    await session.abort();
    return Response.json({ requested: true });
  }
  async function fetch(request: Request) {
    if (!timingSafeEqual(hash(request.headers.get("authorization") ?? ""), authorization)) {
      return Response.json({ error: "unauthorized" }, { status: 401 });
    }
    try {
      const url = new URL(request.url);
      if (codexDaemon && url.pathname.startsWith("/codex/v1/")) {
        url.pathname = url.pathname.slice("/codex".length);
        return await codexDaemon.fetch(new Request(url, request));
      }
      const route = `${request.method} ${url.pathname}`;
      if (route === "GET /v1/health") {
        const health = await driver.health();
        const drivers = directories ? [{ driver: driverId, label: driverLabels[driverId], available: health.available,
          capabilities: { conversation: true, completion: false, native: false, images: true, interactions: false, resume: true, liveTranscript: true as const },
          workspaceRoot: health.workspaceRoot, directoryPolicy: directories.policy }] : undefined;
        if (drivers && codex) {
          const other = await codex.driver.health();
          drivers.push({ ...drivers[0], driver: "codex", label: driverLabels.codex, available: other.available,
            workspaceRoot: other.workspaceRoot });
        }
        // Older clients validate health strictly and omit the opt-in header.
        const commands = driverId === "pi" && driver.commandsVersion === 1 && request.headers.get("Chrona-Run-Commands") === "1";
        const workspaceV1 = workspace && request.headers.get("Chrona-Workspace") === "1";
        return Response.json(remoteHealth.parse(redactTranscript({ ...health, ...(drivers && { drivers }),
          ...(commands && { commandsVersion: 1 }),
          ...(commands && request.headers.get('Chrona-Session') === '1' && { sessionVersion: 1 }),
          ...(commands && request.headers.get('Chrona-Template') === '1' && { templateVersion: 1 }), ...(workspaceV1 && { workspaceVersion: 1 }) }, secrets)));
      }
      if (route === "POST /v1/workspace" && workspace) {
        const data = await inspectWorkspace(workspace, workspaceArgs.parse(await body(request)), secrets);
        if ("head" in data && data.head.includes(token)) throw new ProviderError("forbidden", "Inspection contains a transport credential");
        return Response.json(data, { headers: { "cache-control": "no-store" } });
      }
      if (route === "POST /v1/worktree" && workspace) {
        const result = await worktree(workspace, worktreeArgs.parse(await body(request)));
        return Response.json(result, { headers: { "cache-control": "no-store" } });
      }
      if (route === "GET /v1/environment" && directories) return Response.json(redactTranscript({ hostname: hostname(), platform: platform(), homeDir: directories.homeDir, defaultCwd: directories.defaultCwd, directoryPolicy: directories.policy }, secrets));
      if (route === "GET /v1/directories" && directories) {
        const hidden = z.enum(["true", "false"]).optional().parse(url.searchParams.get("includeHidden") ?? undefined);
        const { path } = directoryArgs.parse({ path: url.searchParams.get("path") ?? undefined });
        return Response.json(redactTranscript(await directories.list(path, hidden === "true"), secrets));
      }
      if (route === "GET /v1/preview" && directories) {
        const { list, ...query } = Object.fromEntries(url.searchParams);
        const args = previewPathArgs.parse(query);
        const entry = await describePreviewPath(directories, args);
        const result = list === "1" && entry.kind === "directory" ? await directories.list(entry.path, false, true) : entry;
        return Response.json(result, { headers: { "cache-control": "no-store" } });
      }
      if (route === "GET /v1/preview/content" && directories) {
        const { revision, ...query } = Object.fromEntries(url.searchParams);
        return await streamPreviewFile(directories, previewPathArgs.parse(query), z.string().min(1).max(160).parse(revision), request.signal, request.headers.get("range") ?? undefined);
      }
      if (route === "GET /v1/file" && directories) {
        const args = Object.fromEntries(url.searchParams);
        const file = await readBoundedFile(directories, fileReadArgs.parse({ ...args,
          offset: args.offset === undefined ? undefined : Number(args.offset),
          maxBytes: args.maxBytes === undefined ? undefined : Number(args.maxBytes),
        }));
        return Response.json(file.encoding === "utf8" ? redactTranscript(file, secrets) : file, { headers: { "cache-control": "no-store" } });
      }
      if (route === "GET /v1/pi-diagnostics" && driver.piDiagnostics) return Response.json(redactTranscript(await driver.piDiagnostics(), secrets));
      if (route === "GET /v1/models") {
        const path = url.searchParams.get("cwd");
        if (path !== null && (!directories || driverId !== "pi")) throw new ProviderError("invalid", "No project catalog");
        const cwd = path === null ? undefined : await directories!.resolve(path);
        if (cwd && directories) {
          // Apply directory policy before Pi evaluates project trust.
          const file = await openPreviewPath(directories, { path: ".pi/settings.json", baseDir: cwd }).catch(error => {
            if (!(error instanceof ProviderError && error.code === "not_found")) throw error;
          });
          if (file) await file.handle.close();
        }
        return Response.json(redactTranscript(await driver.listModels(z.string().max(500).optional().parse(url.searchParams.get("cursor") ?? undefined), cwd), secrets));
      }
      if (route === "POST /v1/operations/start") return await start(request);
      if (route === "GET /v1/restricted-projects") return Response.json(await restrictedCapability());
      if (route === "POST /v1/operations/start-restricted") return await start(request, true);
      const match = /^\/v1\/operations\/([^/]+)\/(status|events|abort|abort-restricted|inject|tool-result|release|restricted-conversation|commands|template)$/.exec(url.pathname);
      if (!match) throw new ProviderError("not_found", "Endpoint not found");
      const id = operationId.parse(match[1]), action = match[2];
      if (request.method === "GET" && action === "status") return Response.json(await observe(id));
      if (request.method === 'POST' && action === 'template' && driverId === 'pi' && driver.commandsVersion === 1) {
        const { name } = z.strictObject({ name: z.string().min(1).max(128) }).parse(await body(request));
        const entry = sessions.get(id);
        if (!entry?.launched || entry.stopping) throw new ProviderError('not_found', 'Template unavailable');
        const session = await entry.pending;
        const text = await session.template?.(name);
        if (!text || entry.stopping || sessions.get(id) !== entry || operations.status(id).outcome || redact(text, secrets, text.length + 16) !== text)
          throw new ProviderError('not_found', 'Template unavailable');
        return Response.json({ text }, { headers: { 'cache-control': 'no-store' } });
      }
      if (request.method === "GET" && action === "commands" && driverId === "pi" && driver.commandsVersion === 1) {
        z.strictObject({}).parse(Object.fromEntries(url.searchParams));
        const entry = sessions.get(id);
        if (!entry?.launched || entry.stopping) throw new ProviderError("not_found", "Pi command directory is unavailable");
        const session = await entry.pending;
        const data = !entry.stopping && sessions.get(id) === entry && !operations.status(id).outcome ? session.commands?.() : null;
        if (!data) throw new ProviderError("not_found", "Pi command directory is unavailable");
        return Response.json(commandDirectory(data.commands, text => redact(text, secrets)), { headers: { "cache-control": "no-store" } });
      }
      if (request.method === "GET" && action === "restricted-conversation") {
        activeParent(id);
        const capability = await restrictedCapability();
        activeParent(id);
        return Response.json(capability);
      }
      if (request.method === "GET" && action === "events") {
        const after = sequence.parse(Number(url.searchParams.get("afterSeq") ?? "0"));
        const waitMs = z.number().int().min(0).max(25_000).parse(Number(url.searchParams.get("waitMs") ?? "0"));
        let frames = operations.events(id, after);
        if (!frames.length && waitMs > 0 && !(await observe(id)).outcome) {
          await waitForEvent(id, waitMs, request.signal);
          frames = operations.events(id, after);
        }
        const extended = url.searchParams.get("transcript") === "2";
        const payload = frames.map(frame => {
          const event = frame.event;
          const needsExtended = event.kind === "live_partial" && event.thinking || event.kind === "transcript_item" &&
            (event.item.kind === "user" || event.item.kind === "text" && event.item.thinking);
          const output = !extended && needsExtended ? { ...frame, event: { kind: "live_partial", text: "" } } : frame;
          return `id: ${frame.seq}\ndata: ${JSON.stringify(output)}\n\n`;
        });
        return new Response(payload.join(""), { headers: { "content-type": "text/event-stream", "cache-control": "no-store" } });
      }
      if (request.method === "POST" && ["abort", "abort-restricted", "inject", "tool-result", "release"].includes(action)) return await control(request, id, action);
      throw new ProviderError("not_found", "Endpoint not found");
    } catch (error) {
      if (directories && ["/v1/preview", "/v1/preview/content"].includes(new URL(request.url).pathname)) return previewFailure(error);
      if (error instanceof z.ZodError || error instanceof SyntaxError) return Response.json({ error: "invalid" }, { status: 400 });
      if (error instanceof ProviderError) return Response.json({ error: error.code }, { status: statusCode[error.code] });
      report("request_failed", error);
      return Response.json({ error: "unknown" }, { status: 503 });
    }
  }
  return {
    fetch, maxBody,
    async close() {
      closed = true;
      for (const id of [...waiters.keys()]) notify(id);
      operations.close();
      await Promise.all([driver.closeIdle?.(), codexDaemon?.close()]);
    },
  };
}

async function body(request: Request): Promise<unknown> {
  const input = await request.text();
  if (Buffer.byteLength(input) > maxBody) throw new ProviderError("invalid", "Request body too large");
  return JSON.parse(input);
}
