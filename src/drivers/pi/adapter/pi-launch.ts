import { createHash, randomUUID } from "node:crypto";
import { existsSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import type { THINKING_LEVELS, ProviderRunInput } from "../../../../internal/contracts/src/steward/index";
import { formatDeferredToolPrompt } from "../../../shell/tool-discovery";
import { modernPi, readPiResources, resourceVersionError, supportsLivePiTools, type PiResources } from "./pi-resources";
import { launchPiProcess, type PiProcess, type PiProcessInput } from "./pi-process";

export type PiProviderOptions = {
  command?: string;
  /** Optional default thinking level; run providerOptions take precedence. */
  thinking?: (typeof THINKING_LEVELS)[number];
  /** User-selected profile; omitted inherits PI_CODING_AGENT_DIR, then Pi's normal HOME/.pi/agent. */
  agentDir?: string;
  configurationRevision?: string;
  /** Node-owned settings only. Never populated by a Run. */
  userEnvironment?: readonly ("development" | "desktop" | "ssh" | "proxy")[];
  userPath?: string;
  cleanCommand?: string;
  catalogCommand?: string;
  /** Version binding for restricted delegation; ordinary operations discover the installed version. */
  expectedVersion?: string; model?: string; resourcesFile?: string; executionMode?: "trusted-local" | "required-isolation";
  chronaExtension: string; webExtension?: string | null; agentUrl?: string;
  /** The browser tool (v2-12): its extension, and where runs get a browser from; without either runs have no browser tool. */
  browserExtension?: string | null; browsers?: { ensure(): string | null };
  workspaceRoot?: string;
  /** Opt-in: end a run whose Pi RPC stream is silent this long outside tool runs and user questions. No default. */
  idleTimeoutMs?: number;
  /** Native reply bound, primarily for trusted hosts/tests; no request is retried. Default 30 seconds. */
  nativeTimeoutMs?: number;
  /** Internal callback after Pi confirms the execution session, before prompting. */
  onSessionIdentified?: (sessionId: string) => void;
  /** Persist the original process identity before a new Run leases that process. */
  onSessionReuse?: (launchRunId: string) => void;
  /** Trusted launcher; closed must reject when stop within the native supervision scope is unconfirmed. */
  launch?: (input: PiProcessInput) => PiProcess;
  /** Absolute guardian resource path supplied by the trusted host. */
  processHelper?: string;
};
export type PiLaunchConfig = {
  options: PiProviderOptions; command: string; agentDir: string; agentDirSource: "option" | "environment" | "default";
  /** Initial version hint, replaced with the installed version by inspectPiLaunch. */
  version: string;
  extension: string; web: string | null; browserExtension: string | null; resources: PiResources; resourceError: string | null;
};
const inside = (parent: string, child: string) => { const path = relative(parent, child); return path === "" || path !== ".." && !path.startsWith(`..${sep}`) && !isAbsolute(path); };
export const profileOverlaps = (profile: string, work: string) => inside(profile, work) || inside(work, profile);

/** Keep the executable explicit while inheriting the selected user's normal Pi environment. */
export function piLaunchConfig(options: PiProviderOptions): PiLaunchConfig {
  const inherited = process.env.PI_CODING_AGENT_DIR || undefined;
  const agentDirSource = options.agentDir !== undefined ? "option" : inherited ? "environment" : "default";
  const agentDir = options.agentDir ?? inherited ?? join(process.env.HOME || homedir(), ".pi", "agent");
  const selected = readPiResources(options.resourcesFile, agentDir, options.workspaceRoot);
  return { options, command: options.command ?? "", agentDir, agentDirSource, version: options.expectedVersion ?? "1.5.2", resources: selected.resources, resourceError: selected.error,
    extension: resolve(options.chronaExtension), web: options.webExtension ? resolve(options.webExtension) : null,
    browserExtension: options.browserExtension ? resolve(options.browserExtension) : null };
}
function validProfile(config: PiLaunchConfig): boolean {
  if (!isAbsolute(config.agentDir)) return false;
  try {
    const stat = statSync(config.agentDir);
    if (config.agentDirSource === "default") return stat.isDirectory();
    return stat.isDirectory() && realpathSync(config.agentDir) === config.agentDir;
  } catch (error) {
    return config.agentDirSource === "default" && (error as NodeJS.ErrnoException).code === "ENOENT";
  }
}
const isolationError = "Pi required-isolation is no longer supported; configure trusted-local execution";
export function configurationError(config: PiLaunchConfig): string | null {
  if (config.options.executionMode === "required-isolation") return isolationError;
  if (!isAbsolute(config.command)) return "Configure an absolute, service-specific Pi executable";
  if (!validProfile(config)) return config.agentDirSource === "default" ? "Pi default profile must be a directory" : "Pi profile must be an existing canonical directory";
  if (config.options.workspaceRoot && profileOverlaps(config.agentDir, resolve(config.options.workspaceRoot))) return "Pi profile must be separate from the session workspace";
  if (config.resourceError) return config.resourceError;
  const extensions = [[config.extension, "Chrona tools extension missing"], [config.web, "Pi web extension missing"], [config.browserExtension, "Pi browser extension missing"]] as const;
  return extensions.find(([path]) => path && !existsSync(path))?.[1] ?? null;
}
/** Pi-owned environment transported by the host, including the user's selected profile. */
export const PI_MODEL_ENVIRONMENT_KEYS = ["PI_CODING_AGENT_DIR", "SSL_CERT_FILE", "SSL_CERT_DIR", "NODE_EXTRA_CA_CERTS", "ANTHROPIC_API_KEY", "OPENAI_API_KEY", "GEMINI_API_KEY", "GOOGLE_API_KEY", "OPENROUTER_API_KEY", "GROQ_API_KEY", "XAI_API_KEY", "MISTRAL_API_KEY", "CEREBRAS_API_KEY", "KRILL_API_KEY", "DEEPSEEK_API_KEY"] as const;
/** Chrona/QQ/database secrets are not inherited. Pi's own model credentials remain its responsibility. */
const groups = {
  development: ["USER", "LOGNAME", "SHELL", "TMPDIR", "EDITOR", "VISUAL", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME", "XDG_CACHE_HOME",
    "NIX_PATH", "NIX_PROFILES", "NIX_SSL_CERT_FILE", "LC_COLLATE", "LC_MESSAGES", "LC_MONETARY", "LC_NUMERIC", "LC_TIME", "LC_PAPER", "LC_ADDRESS", "LC_NAME", "LC_TELEPHONE", "LC_MEASUREMENT", "LC_IDENTIFICATION"],
  desktop: ["XDG_RUNTIME_DIR", "DBUS_SESSION_BUS_ADDRESS", "DISPLAY", "WAYLAND_DISPLAY", "XAUTHORITY"],
  ssh: ["SSH_AUTH_SOCK"],
  proxy: ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "all_proxy", "no_proxy"],
};
export function piEnvironment(config: PiLaunchConfig): NodeJS.ProcessEnv {
  const allowed = ["HOME", "PATH", "LANG", "LC_ALL", "LC_CTYPE", "TZ", ...PI_MODEL_ENVIRONMENT_KEYS];
  for (const group of config.options.userEnvironment ?? []) allowed.push(...groups[group]);
  const env = Object.fromEntries(allowed.flatMap(key => process.env[key] === undefined ? [] : [[key, process.env[key]]]));
  if (config.options.userPath) env.PATH = config.options.userPath;
  return { ...env, HOME: process.env.HOME || homedir(), PI_CODING_AGENT_DIR: config.agentDir };
}

/** File identities detect atomic profile switches even when the Pi version is unchanged. */
export function piRevision(config: PiLaunchConfig, cwd?: string) {
  const files = [config.command, config.options.catalogCommand, config.options.resourcesFile, config.extension,
    ...config.resources.extensions, ...config.resources.skills, ...["settings.json", "models.json", "mcp.json", "trust.json", "extensions", "skills"].map(name => join(config.agentDir, name)),
    ...(cwd ? ["settings.json", "extensions", "skills"].map(name => join(cwd, ".pi", name)) : [])];
  const hash = createHash("sha256").update(JSON.stringify([cwd, piEnvironment(config)]));
  for (const path of files) {
    if (!path) continue;
    const file = statSync(path, { bigint: true, throwIfNoEntry: false });
    hash.update(JSON.stringify([path, file && [file.dev, file.ino, file.size, file.mtimeNs, file.ctimeNs].map(String)]));
  }
  return hash.digest("hex");
}
async function probe(config: PiLaunchConfig): Promise<{ ok: boolean; version: string; error?: string }> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const cwd = config.agentDirSource === "default" && !existsSync(config.agentDir) ? process.env.HOME || homedir() : config.agentDir;
    const child = (config.options.launch ?? launchPiProcess)({ file: config.command, args: ["--version"], cwd, env: piEnvironment(config), timeoutMs: 3000, helperPath: config.options.processHelper });
    let output = "";
    const deadline = Date.now() + 3000;
    timer = setTimeout(() => child.kill("SIGKILL"), 3000);
    child.stdout.on("data", (chunk: Buffer) => { output = (output + chunk.toString("utf8")).slice(-256); });
    child.stderr.resume();
    child.stdin.on("error", () => child.kill("SIGKILL"));
    child.stdin.end();
    const { code, signal } = await child.closed;
    return { ok: Date.now() < deadline && code === 0 && signal === null, version: output.trim() };
  } catch (error) { return { ok: false, version: "", error: error instanceof Error ? error.message : "Pi process supervision unavailable" }; }
  finally { clearTimeout(timer); }
}
type VersionProbe = Awaited<ReturnType<typeof probe>>;
const healthVersions = new WeakMap<NonNullable<PiProviderOptions["launch"]>, {
  key: string; expires: number; result: Promise<VersionProbe>;
}>();
async function healthVersion(config: PiLaunchConfig): Promise<VersionProbe> {
  const launch = config.options.launch ?? launchPiProcess;
  let file;
  try { file = statSync(config.command, { bigint: true, throwIfNoEntry: false }); }
  catch (error) {
    console.error(JSON.stringify({ component: "pi", event: "health_version_stat_failed", error: String(error) }));
    return probe(config);
  }
  if (!file) return probe(config);
  const key = JSON.stringify([config.command, config.agentDir, config.agentDirSource,
    String(file.dev), String(file.ino), String(file.mode), String(file.size), String(file.mtimeNs), String(file.ctimeNs)]);
  const cached = healthVersions.get(launch);
  if (cached?.key === key && cached.expires > Date.now()) return cached.result;
  // Health is an observation; launch admission still probes afresh. Bound wrapper/dependency staleness to 30 seconds.
  const entry = { key, expires: Date.now() + 30_000, result: probe(config) };
  healthVersions.set(launch, entry);
  const result = await entry.result;
  if ((!result.ok || !supportedPi(result.version)) && healthVersions.get(launch) === entry) healthVersions.delete(launch);
  return result;
}
const supportedPi = (version: string) => version === "0.85.0" || modernPi(version);

/** Resolve the installed version for this operation. Restricted delegation retains its version binding. */
export async function inspectPiLaunch(config: PiLaunchConfig, reuseHealthVersion = false, requireConfiguredVersion = false): Promise<string | null> {
  const invalid = configurationError(config);
  if (invalid) return invalid;
  const pinnedVersion = config.options.expectedVersion ?? "1.5.2";
  if (requireConfiguredVersion && !supportedPi(pinnedVersion)) return "Unsupported Pi version pin";
  const pi = await (reuseHealthVersion ? healthVersion(config) : probe(config));
  if (!pi.ok) return pi.error ?? "Pi binary unavailable or version probe timed out";
  if (requireConfiguredVersion && pi.version !== pinnedVersion) return "Pi version does not match the configured pin";
  if (!supportedPi(pi.version)) return "Unsupported installed Pi version";
  const resourceError = resourceVersionError(config.resources, pi.version);
  if (resourceError) return resourceError;
  config.version = pi.version;
  return null;
}
export async function listPiModels(options: PiProviderOptions): Promise<string[]> {
  const config = piLaunchConfig(options);
  if (!isAbsolute(config.command) || !validProfile(config)) throw new Error("Pi model catalog is unavailable");
  const child = (options.launch ?? launchPiProcess)({ file: config.command, args: ["--list-models"],
    cwd: existsSync(config.agentDir) ? config.agentDir : homedir(), env: piEnvironment(config), timeoutMs: 5000, helperPath: options.processHelper });
  let output = "";
  let exceeded = false;
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    if (exceeded) return;
    if (Buffer.byteLength(output) + Buffer.byteLength(chunk) > 256 * 1024) { exceeded = true; child.kill("SIGKILL"); }
    else output += chunk;
  });
  child.stderr.resume();
  child.stdin.on("error", () => child.kill("SIGKILL"));
  child.stdin.end();
  const { code } = await child.closed;
  if (code !== 0 || exceeded) throw new Error("Pi could not list available models");
  const lines = output.split(/\r?\n/);
  const header = lines.findIndex(line => /^provider\s+model\s+context\s+max-out\b/.test(line.trim()));
  if (header < 0 && !lines.some(line => /^No models available\./.test(line.trim()))) throw new Error("Pi model catalog format is unknown");
  return header < 0 ? [] : lines.slice(header + 1).flatMap(line => {
    const row = line.trim().match(/^(\S+)\s+(\S+)\s+\S+\s+\S+\s+(?:yes|no)\s+(?:yes|no)\s*$/);
    return row ? [`${row[1]}/${row[2]}`] : [];
  });
}

function additionalExtensions(config: PiLaunchConfig, input: ProviderRunInput, browser: string | null) {
  const extensions = new Set([config.extension]);
  if (config.web) extensions.add(config.web);
  if (browser && config.browserExtension) extensions.add(config.browserExtension);
  for (const extension of config.resources.extensions) extensions.add(extension);
  const hasDeferredTools = modernPi(config.version) && input.tools?.some(tool => !tool.direct);
  if (supportsLivePiTools(config.version) || modernPi(config.version) && (input.searchTools || hasDeferredTools)) extensions.add("builtin:tool-search");
  if (supportsLivePiTools(config.version) || hasDeferredTools) extensions.add("builtin:codemode");
  return extensions;
}
/** `browser`: the executable this run's browser tool uses (v2-12), or null for no browser tool. */
export function piArguments(config: PiLaunchConfig, input: ProviderRunInput, prompt: string, browser: string | null = null) {
  if (config.options.executionMode === "required-isolation") throw new Error(isolationError);
  const args = ["--mode", "rpc", "--session-dir", resolve(input.sessionDir), "--session-id", input.sessionId ?? randomUUID()];
  const restricted = input.providerOptions?.chronaRestrictedDelegation === true;
  if (restricted) {
    if (!modernPi(config.version)) throw new Error("Restricted delegation requires Pi 1.3 or later");
    const names = input.tools?.map(tool => tool.name) ?? [];
    if (names.some(name => !/^m_[\w-]{1,62}$/.test(name)) || new Set(names).size !== names.length) {
      throw new Error("Restricted delegation requires unique Chrona tool names");
    }
    args.push("--no-extensions", "--no-mcp", "--no-skills", "--no-prompt-templates", "--no-context-files", "--no-themes", "-e", config.extension);
    if (names.length) args.push("--tools", names.join(","));
    else args.push("--no-tools");
  } else {
    for (const extension of additionalExtensions(config, input, browser)) args.push("-e", extension);
    for (const skill of config.resources.skills) args.push("--skill", skill);
  }
  if (!restricted && supportsLivePiTools(config.version)) {
    prompt = "";
  } else if (!restricted && modernPi(config.version) && input.tools?.some(tool => !tool.direct)) {
    args.push("--tools", "+tool_search,+codemode");
    const catalog = formatDeferredToolPrompt(input.tools, "codemode");
    if (catalog) prompt += `\n\n${catalog}`;
  }
  args.push("--append-system-prompt", prompt);
  const model = input.model ?? config.options.model;
  if (model) args.push("--model", model);
  const thinking = input.providerOptions?.thinking ?? config.options.thinking;
  if (thinking !== undefined) args.push("--thinking", String(thinking));
  return args;
}
