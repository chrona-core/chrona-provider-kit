import { Database } from "bun:sqlite";
import { constants } from "node:fs";
import { lstat, mkdir, open, opendir } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { z } from "zod";
import { digestOf, ProviderError } from "../shell/operations";
import { redact } from "../shell/redaction";
import type { DirectoryBrowser } from "./directories";

const pathString = z.string().min(1).max(8192).refine(value => !value.includes("\0"));
const absolutePath = pathString.refine(isAbsolute);
const commit = z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i);
export const workspaceArgs = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("list"), path: absolutePath, relative: pathString.optional() }),
  z.strictObject({ action: z.literal("review"), path: absolutePath, base: commit.optional() }),
]);
export const worktreeArgs = z.strictObject({ providerId: z.string().min(1).max(64), path: absolutePath, base: commit, requestKey: z.string().min(1).max(200) });
export const worktreeResult = z.strictObject({ path: absolutePath, base: commit });
const entry = z.strictObject({ name: pathString, kind: z.enum(["directory", "file"]), ignored: z.boolean().optional() });
const listing = z.strictObject({ entries: z.array(entry), truncated: z.boolean() });
const review = z.strictObject({ head: commit, changes: z.string(), patch: z.string(), truncated: z.boolean() });
const limit = 65_536;
const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));
const envelope = (data: unknown) => ({ query: "workspace", version: 1, data });
export const workspaceResult = z.union([listing, review]).refine(data => bytes(envelope(data)) <= limit);
export const workspaceResponseBytes = limit;
export type WorkspaceArgs = z.infer<typeof workspaceArgs>;
export type WorktreeArgs = z.infer<typeof worktreeArgs>;
type Listing = z.infer<typeof listing>;
type Review = z.infer<typeof review>;

type Caller = { kind?: string; module?: string };
export function requireChatWorktreeCaller(caller?: Caller) {
  if (caller?.kind !== "module" || caller.module !== "chat") throw new ProviderError("forbidden", "Only Chat can create a worktree");
}

function clip(value: string, max: number) {
  let start = 0, end = value.length;
  while (start < end) {
    const middle = Math.ceil((start + end) / 2);
    if (bytes(value.slice(0, middle)) - 2 <= max) start = middle;
    else end = middle - 1;
  }
  if (/[\uD800-\uDBFF]$/.test(value.slice(0, start))) start--;
  return value.slice(0, start);
}

export function boundWorkspace(result: Listing | Review, secrets: readonly string[] = []): Listing | Review {
  const clean = (text: string) => redact(text, secrets, text.length + 16);
  if ("entries" in result) {
    const data: Listing = { entries: [], truncated: result.truncated };
    let size = bytes(envelope(data));
    for (const row of result.entries) {
      if (clean(row.name) !== row.name) { data.truncated = true; continue; }
      size += bytes(row) + (data.entries.length ? 1 : 0);
      if (size > limit) { data.truncated = true; break; }
      data.entries.push(row);
    }
    return data;
  }
  const data: Review = { head: result.head, changes: "", patch: "", truncated: result.truncated };
  const available = limit - bytes(envelope(data));
  const changes = clean(result.changes), patch = clean(result.patch);
  data.changes = clip(changes, available);
  data.patch = clip(patch, available - bytes(data.changes) + 2);
  data.truncated ||= data.changes !== changes || data.patch !== patch;
  return data;
}

function ioError(error: unknown): never {
  const code = (error as NodeJS.ErrnoException).code;
  if (code === "EACCES" || code === "EPERM" || code === "ELOOP") throw new ProviderError("forbidden", "Workspace access denied");
  if (code === "ENOENT" || code === "ENOTDIR") throw new ProviderError("not_found", "Workspace path was not found");
  throw error;
}

async function canonicalDirectory(browser: DirectoryBrowser, path: string) {
  if (path !== resolve(path) || await browser.resolve(path) !== path) {
    throw new ProviderError("forbidden", "Workspace directories must be canonical and cannot traverse symbolic links");
  }
  return path;
}

async function metadata(path: string) {
  try {
    const info = await lstat(path, { bigint: true });
    if (!info.isFile() && !info.isDirectory()) throw new ProviderError("forbidden", "Unsafe Git metadata path");
    return info;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") ioError(error);
  }
}

async function pointer(path: string) {
  const info = await metadata(path);
  if (!info?.isFile() || info.size > 8192n) throw new ProviderError("forbidden", "Invalid Git metadata pointer");
  const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK | (constants.O_NOFOLLOW ?? 0)).catch(ioError);
  try {
    const buffer = Buffer.alloc(8193);
    const { bytesRead } = await file.read(buffer);
    if (bytesRead > 8192) throw new ProviderError("forbidden", "Invalid Git metadata pointer");
    return buffer.subarray(0, bytesRead).toString().replace(/\r?\n$/, "");
  } finally { await file.close(); }
}

const environment = {
  PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, LC_ALL: "C", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0", GIT_ATTR_NOSYSTEM: "1", GIT_NO_LAZY_FETCH: "1", GIT_ALLOW_PROTOCOL: "",
};
const gitSettings = ["core.hooksPath=/dev/null", "core.fsmonitor=false", "core.untrackedCache=false", "core.attributesFile=/dev/null",
  "core.pager=", "core.excludesFile=/dev/null", "core.symlinks=true", "core.quotePath=true", "maintenance.auto=false", "gc.auto=0", "worktree.useRelativePaths=false"];

async function git(cwd: string, args: string[], timeout = 10_000, paths?: string[]) {
  const command = Bun.which("git");
  if (!command) throw new ProviderError("not_found", "Git is unavailable on this node");
  const child = Bun.spawn([command, "--no-pager", "--no-replace-objects", ...gitSettings.flatMap(setting => ["-c", setting]), ...args], {
    cwd, env: environment, stdin: paths ? new Blob([paths.join("\0"), "\0"]) : "ignore", stdout: "pipe", stderr: "ignore", timeout, killSignal: "SIGKILL",
  });
  const buffer = Buffer.alloc(limit);
  let size = 0, truncated = false;
  for await (const chunk of child.stdout) {
    const available = limit - size;
    size += Buffer.from(chunk).copy(buffer, size, 0, available);
    if (chunk.byteLength > available) { truncated = true; child.kill("SIGKILL"); break; }
  }
  const code = await child.exited;
  if (!truncated && code !== 0 && !(paths && code === 1)) throw new ProviderError("conflict", "Git could not confirm the workspace operation");
  return { text: buffer.subarray(0, size).toString(), truncated };
}

async function checkGitStore(path: string) {
  const pending = [path];
  for (const current of pending) {
    if (!(await metadata(current))?.isDirectory()) continue;
    const directory = await opendir(current).catch(ioError);
    try {
      for await (const child of directory) {
        if (child.isDirectory()) pending.push(join(current, child.name));
        else if (!child.isFile()) throw new ProviderError("forbidden", "Git storage contains a symbolic link or special file");
      }
    } catch (error) { ioError(error); }
  }
}

async function repository(browser: DirectoryBrowser, path: string, ignoreOnly = false) {
  await canonicalDirectory(browser, path);
  const dotGit = join(path, ".git");
  const info = await metadata(dotGit);
  if (!info) throw new ProviderError("not_found", "Choose the root of a Git working tree");
  let admin = dotGit, common = dotGit;
  if (info.isFile()) {
    const gitfile = await pointer(dotGit);
    if (!gitfile.startsWith("gitdir: ")) throw new ProviderError("forbidden", "Invalid Git working tree link");
    admin = await canonicalDirectory(browser, resolve(path, gitfile.slice(8)));
    common = await canonicalDirectory(browser, resolve(admin, await pointer(join(admin, "commondir"))));
    if (dirname(admin) !== join(common, "worktrees") || resolve(admin, await pointer(join(admin, "gitdir"))) !== dotGit) {
      throw new ProviderError("forbidden", "Git working tree link does not point back to this project");
    }
  } else if (await metadata(join(admin, "commondir"))) {
    throw new ProviderError("forbidden", "Unexpected Git common directory link");
  }
  // check-ignore reads the index and ignore rules, not object contents or refs.
  if (!ignoreOnly) {
    for (const name of ["objects", "refs", "reftable"]) await checkGitStore(join(common, name));
    if (admin !== common) await checkGitStore(join(admin, "refs"));
  }
  for (const name of ["info", "info/attributes", "info/exclude", "packed-refs", "shallow", "worktrees"]) await metadata(join(common, name));
  for (const name of ["HEAD", "index", "info", "info/sparse-checkout"]) await metadata(join(admin, name));
  if (await metadata(join(common, "objects", "info", "alternates"))) throw new ProviderError("forbidden", "External Git object stores are unavailable");
  for (const config of [join(common, "config"), join(admin, "config.worktree")]) {
    const configInfo = await metadata(config);
    if (!configInfo) continue;
    if (!configInfo.isFile()) throw new ProviderError("forbidden", "Invalid Git configuration file");
    const keys = await git(path, ["config", "--file", config, "--no-includes", "--list", "--name-only", "-z"]);
    // Filters may execute programs even during status, and includes can silently define filters.
    if (keys.truncated || keys.text.split("\0").some(key => /^(?:include\.|includeif\.|filter\.|core\.worktree$)/.test(key.toLowerCase()))) {
      throw new ProviderError("forbidden", "Git configuration uses unsupported includes, filters or working tree overrides");
    }
  }
  const run = (args: string[], timeout?: number, paths?: string[]) => git(path, [`--git-dir=${admin}`, `--work-tree=${path}`, ...args], timeout, paths);
  return { admin, common, run };
}

async function headOf(repo: Awaited<ReturnType<typeof repository>>) {
  const { text } = await repo.run(["rev-parse", "--verify", "HEAD^{commit}"]);
  return commit.parse(text.trim());
}

async function markIgnored(browser: DirectoryBrowser, root: string, directory: string, entries: Listing["entries"]) {
  if (!entries.length || !Bun.which("git")) return;
  try {
    // A workspace may contain several independent repositories. Stay inside its binding.
    let repoRoot = directory;
    while (!await metadata(join(repoRoot, ".git"))) {
      if (repoRoot === root) return;
      repoRoot = dirname(repoRoot);
    }
    const repo = await repository(browser, repoRoot, true);
    const prefix = relative(repoRoot, directory).split(sep).join('/');
    const paths = entries.map(row => prefix ? prefix + '/' + row.name : row.name);
    const result = await repo.run(["check-ignore", "--stdin", "-z"], 2000, paths);
    const ignored = new Set(result.text.split("\0").slice(0, -1));
    entries.forEach((row, index) => { if (ignored.has(paths[index]!)) row.ignored = true; });
  } catch (error) {
    if (!(error instanceof ProviderError)) throw error;
    console.warn(JSON.stringify({ component: "workspace", event: "ignore_rules_unavailable", code: error.code }));
  }
}

export async function inspectWorkspace(browser: DirectoryBrowser, input: WorkspaceArgs, secrets: readonly string[] = []) {
  if (input.action === "list") {
    const root = await canonicalDirectory(browser, input.path);
    const subdir = input.relative ?? ".";
    if (isAbsolute(subdir) || subdir.split(/[\\/]/).some(part => part === ".." || part.toLowerCase() === ".git")) {
      throw new ProviderError("forbidden", "Workspace relative directory escapes its project root");
    }
    const current = await canonicalDirectory(browser, join(root, subdir));
    const directory = await opendir(current).catch(ioError);
    const result: Listing = { entries: [], truncated: false };
    let size = bytes(envelope(result));
    try {
      for await (const child of directory) {
        if (child.name.toLowerCase() === ".git" || !child.isFile() && !child.isDirectory()) continue;
        const row = { name: child.name, kind: child.isFile() ? "file" : "directory" } as const;
        size += bytes(row) + (result.entries.length ? 1 : 0);
        if (size > limit) { result.truncated = true; break; }
        result.entries.push(row);
      }
    } catch (error) { ioError(error); }
    await markIgnored(browser, root, current, result.entries);
    result.entries.sort((a, b) => a.name.localeCompare(b.name));
    return boundWorkspace(result, secrets);
  }
  const repo = await repository(browser, input.path);
  const head = await headOf(repo), base = input.base?.toLowerCase() ?? head;
  if (base !== head && (await repo.run(["cat-file", "-t", base])).text.trim() !== "commit") {
    throw new ProviderError("invalid", "Review base must name a Git commit");
  }
  const changes = await repo.run(["status", "--porcelain=v1", "--untracked-files=normal", "--ignore-submodules=all", "--no-renames"]);
  const patch = await repo.run(["diff", "--no-ext-diff", "--no-textconv", "--no-color", "--no-renames", "--ignore-submodules=all", "-O/dev/null", base, "--"]);
  return boundWorkspace({ head, changes: changes.text, patch: patch.text, truncated: changes.truncated || patch.truncated }, secrets);
}

export function createWorktreeTool(journal: string, validateResult?: (result: z.infer<typeof worktreeResult>) => void) {
  const pending = new Map<string, { digest: string; promise: Promise<z.infer<typeof worktreeResult>> }>();
  async function create(browser: DirectoryBrowser, input: WorktreeArgs, key: string, digest: string) {
    const repo = await repository(browser, input.path);
    const parent = await canonicalDirectory(browser, dirname(input.path));
    const target = join(parent, `.chrona-worktree-${key.slice(0, 32)}`);
    const result = worktreeResult.parse({ path: target, base: input.base });
    validateResult?.(result);
    const reason = `Chrona workspace ${digest}`;
    const db = new Database(journal, { create: true, strict: true });
    try {
      db.exec("PRAGMA synchronous = FULL; PRAGMA busy_timeout = 3000; CREATE TABLE IF NOT EXISTS worktrees (key TEXT PRIMARY KEY, digest TEXT NOT NULL, identity TEXT)");
      const select = db.query<{ digest: string; identity: string | null }, [string]>("SELECT digest, identity FROM worktrees WHERE key = ?");
      let receipt = select.get(key);
      if (!receipt) {
        if (await metadata(target)) throw new ProviderError("conflict", "Worktree destination already exists");
        if (await headOf(repo) !== input.base) throw new ProviderError("conflict", "Workspace HEAD changed since confirmation");
        const claimed = db.query("INSERT OR IGNORE INTO worktrees (key, digest) VALUES (?, ?)").run(key, digest).changes;
        if (claimed) {
          // Reserve the empty directory ourselves so Git never writes into a pre-existing user directory.
          try { await mkdir(target, { mode: 0o700 }); }
          catch (error) {
            if ((error as NodeJS.ErrnoException).code === "EEXIST") throw new ProviderError("conflict", "Worktree destination already exists");
            ioError(error);
          }
          await repo.run(["worktree", "add", "--detach", "--lock", "--reason", reason, "--", target, input.base], 60_000);
        }
        receipt = select.get(key);
      }
      if (!receipt || receipt.digest !== digest) throw new ProviderError("conflict", "Worktree request key was used with different arguments");
      const targetInfo = await metadata(target);
      if (!targetInfo?.isDirectory()) throw new ProviderError("conflict", "Worktree destination is missing; its previous creation cannot be confirmed");
      const linked = await repository(browser, target);
      const adminInfo = await metadata(linked.admin);
      if (!adminInfo?.isDirectory()) throw new ProviderError("conflict", "Worktree registration disappeared");
      const identity = digestOf([linked.admin, String(targetInfo.dev), String(targetInfo.ino), String(adminInfo.dev), String(adminInfo.ino)]);
      if (linked.common !== repo.common || receipt.identity && identity !== receipt.identity) {
        throw new ProviderError("conflict", "Worktree destination no longer belongs to this request");
      }
      const lock = join(linked.admin, "locked");
      if (!receipt.identity) {
        if (!await metadata(lock) || (await pointer(lock)) !== reason || await headOf(linked) !== input.base) {
          throw new ProviderError("conflict", "Worktree checkout could not be confirmed");
        }
        db.query("UPDATE worktrees SET identity = ? WHERE key = ?").run(identity, key);
      }
      if (await metadata(lock) && (await pointer(lock)) === reason) {
        try { await repo.run(["worktree", "unlock", "--", target]); }
        catch (error) { console.error(JSON.stringify({ component: "workspace", event: "worktree_unlock_failed", error: String(error) })); }
      }
      return result;
    } finally { db.close(); }
  }
  return (browser: DirectoryBrowser, input: WorktreeArgs) => {
    const normalized = { ...input, base: input.base.toLowerCase() };
    const key = digestOf([input.providerId, input.requestKey]), digest = digestOf(normalized);
    const existing = pending.get(key);
    if (existing) {
      if (existing.digest !== digest) throw new ProviderError("conflict", "Worktree request key was used with different arguments");
      return existing.promise;
    }
    const promise = create(browser, normalized, key, digest).finally(() => { pending.delete(key); });
    pending.set(key, { digest, promise });
    return promise;
  };
}
