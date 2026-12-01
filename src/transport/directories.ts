import { readdir, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { ProviderError } from "../shell/operations";

export type DirectoryPolicy = { mode: "unrestricted" | "restricted"; allowedRoots: string[] };

async function directory(path: string) {
  if (!isAbsolute(path) || path.includes("\0")) throw new ProviderError("invalid", "Use an absolute directory path");
  try {
    const canonical = await realpath(path);
    if ((await stat(canonical)).isDirectory()) return canonical;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "EACCES" || code === "EPERM") throw new ProviderError("forbidden", "Directory access denied");
    if (code !== "ENOENT" && code !== "ENOTDIR" && code !== "ELOOP") throw error;
  }
  throw new ProviderError("not_found", "Directory was not found");
}

export async function createDirectoryBrowser(workspace: string, roots: string[] = []) {
  const defaultCwd = await directory(workspace);
  const allowedRoots = [...new Set(await Promise.all(roots.map(directory)))];
  const policy: DirectoryPolicy = { mode: allowedRoots.length ? "restricted" : "unrestricted", allowedRoots };
  const allowed = (path: string) => policy.mode === "unrestricted" || allowedRoots.some(root => {
    const suffix = relative(root, path);
    return suffix !== ".." && !suffix.startsWith(`..${sep}`) && !isAbsolute(suffix);
  });
  const homeDir = allowedRoots[0] ?? await directory(homedir()).catch(() => defaultCwd);
  const shortcuts = policy.mode === "restricted" ? allowedRoots.map(path => ({ path, label: path })) :
    [...new Map([[homeDir, { label: "Home", path: homeDir }], [defaultCwd, { label: "Workspace", path: defaultCwd }]]).values()];
  async function resolve(path: string) {
    const canonical = await directory(path);
    if (!allowed(canonical)) throw new ProviderError("forbidden", "Directory is outside the allowed roots");
    return canonical;
  }
  return { policy, homeDir, defaultCwd, resolve, async list(path = homeDir, includeHidden = false) {
    const currentPath = await resolve(path);
    const parent = dirname(currentPath);
    const names = (await readdir(currentPath, { withFileTypes: true }))
      .filter(entry => (entry.isDirectory() || entry.isSymbolicLink()) && (includeHidden || !entry.name.startsWith(".")))
      .sort((a, b) => a.name.localeCompare(b.name));
    const entries: { name: string; path: string; isGitRepo: boolean }[] = [];
    const listing = { currentPath, parentPath: parent !== currentPath && allowed(parent) && !allowedRoots.includes(currentPath) ? parent : null,
      roots: shortcuts, entries, truncated: false };
    let bytes = Buffer.byteLength(JSON.stringify(listing));
    if (bytes > 65_536) throw new ProviderError("capacity", "Directory metadata exceeds the response limit");
    for (const entry of names) {
      const path = await resolve(join(currentPath, entry.name)).catch((error: unknown) => {
        if (error instanceof ProviderError && (error.code === "forbidden" || error.code === "not_found")) return undefined;
        throw error;
      });
      if (!path) continue;
      const isGitRepo = await stat(join(path, ".git")).then(value => value.isDirectory() || value.isFile(), () => false);
      const row = { name: entry.name, path, isGitRepo };
      bytes += Buffer.byteLength(JSON.stringify(row)) + 1;
      if (entries.length === 200 || bytes > 65_536) {
        listing.truncated = true;
        break;
      }
      entries.push(row);
    }
    return listing;
  } };
}

export type DirectoryBrowser = Awaited<ReturnType<typeof createDirectoryBrowser>>;
