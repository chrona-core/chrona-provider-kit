import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { access, chmod, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { digestOf } from "../shell/operations";
import { createDirectoryBrowser } from "./directories";
import { createWorktreeTool, inspectWorkspace, workspaceArgs } from "./workspace";

async function fixture() {
  const area = await realpath(await mkdtemp(join(tmpdir(), "chrona-workspace-")));
  const root = join(area, "allowed", "project"), outside = join(area, "outside");
  await mkdir(root, { recursive: true });
  await mkdir(outside);
  const git = (...args: string[]) => {
    const result = Bun.spawnSync(["git", ...args], { cwd: root, env: {
      PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_AUTHOR_NAME: "Fixture",
      GIT_AUTHOR_EMAIL: "fixture@example.invalid", GIT_COMMITTER_NAME: "Fixture", GIT_COMMITTER_EMAIL: "fixture@example.invalid",
    } });
    expect(result.exitCode, result.stderr.toString()).toBe(0);
    return result.stdout.toString().trim();
  };
  git("init", "-q", "-b", "fixture");
  await writeFile(join(root, "tracked.txt"), "at base\n");
  git("add", "tracked.txt");
  git("commit", "-qm", "baseline");
  const base = git("rev-parse", "HEAD");
  const browser = await createDirectoryBrowser(dirname(root), [dirname(root)]);
  const journal = join(area, "worktrees.sqlite");
  return { root, outside, browser, base, git, journal, async [Symbol.asyncDispose]() { await rm(area, { recursive: true, force: true }); } };
}

test("[CHAT-086] [PKIT-031] workspace Git ignores respect tracked files, nested rules and negation", async () => {
  await using f = await fixture();
  const { root, browser } = f;
  await writeFile(join(root, ".gitignore"), "*.txt\nbuild/\n");
  await mkdir(join(root, "build"));
  await mkdir(join(root, "src"));
  await writeFile(join(root, "src", ".gitignore"), "!keep.txt\n");
  for (const name of ["keep.txt", "ignore me.txt"]) await writeFile(join(root, "src", name), "");
  const ignored = async (relative: string) => {
    const result = await inspectWorkspace(browser, { path: dirname(root), action: "list", relative });
    if (!("entries" in result)) throw Error("expected listing");
    return result.entries.filter(item => item.ignored).map(item => item.name);
  };
  expect(await ignored("project")).toEqual(["build"]);
  expect(await ignored("project/src")).toEqual(["ignore me.txt"]);
});

test("[CHAT-086] [PKIT-031] workspace lists project entries and bounds read-only Git review", async () => {
  await using f = await fixture();
  const { root, outside, git, browser, base } = f;
  await mkdir(join(root, "nested"));
  await symlink(outside, join(root, "escape"), "dir");
  await symlink(root, join(root, "alias"), "dir");
  await writeFile(join(root, "untracked.txt"), "untracked body must stay private\n");
  const inspect = (raw: unknown) => inspectWorkspace(browser, workspaceArgs.parse(raw));
  expect(await inspect({ path: root, action: "list" })).toEqual({ entries: [
    { name: "nested", kind: "directory" }, { name: "tracked.txt", kind: "file" }, { name: "untracked.txt", kind: "file" },
  ], truncated: false });
  expect(await inspect({ path: root, action: "list", relative: "nested" })).toEqual({ entries: [], truncated: false });
  for (const relative of ["../", outside, "nested/../alias", ".git/objects", "escape", "alias"]) {
    await expect(inspect({ path: root, action: "list", relative })).rejects.toMatchObject({ code: "forbidden" });
  }
  await expect(inspect({ path: outside, action: "list" })).rejects.toMatchObject({ code: "forbidden" });
  if (process.getuid?.() !== 0) {
    const denied = join(root, "nested");
    await chmod(denied, 0o000);
    try { await expect(inspect({ path: root, action: "list", relative: "nested" })).rejects.toMatchObject({ code: "forbidden" }); }
    finally { await chmod(denied, 0o700); }
  }
  await expect(inspect({ path: join(root, "nested"), action: "review" })).rejects.toMatchObject({ code: "not_found" });
  await writeFile(join(root, "tracked.txt"), "staged version\n");
  git("add", "tracked.txt");
  await writeFile(join(root, "tracked.txt"), "current version\n");
  const marker = join(outside, "external-ran");
  const executable = join(outside, "external-diff");
  await writeFile(executable, `#!/bin/sh\ntouch '${marker}'\n`, { mode: 0o700 });
  git("config", "diff.external", executable);
  git("config", "diff.fixture.textconv", executable);
  git("config", "core.fsmonitor", executable);
  await writeFile(join(root, ".gitattributes"), "tracked.txt diff=fixture\n");
  const result = await inspect({ path: root, action: "review", base });
  if (!("changes" in result)) throw new Error("Expected workspace review");
  expect(result.head).toBe(base);
  expect(result.changes).toContain("MM tracked.txt");
  expect(result.changes).toContain("untracked.txt");
  expect(result.patch).toContain("+current version");
  expect(result.patch).not.toContain("untracked body must stay private");
  expect(result.truncated).toBe(false);
  await expect(access(marker)).rejects.toMatchObject({ code: "ENOENT" });
  await writeFile(join(root, "tracked.txt"), "反\t\"\\\n".repeat(30_000));
  const large = await inspect({ path: root, action: "review" });
  expect(large).toMatchObject({ head: base, truncated: true });
  expect(Buffer.byteLength(JSON.stringify({ query: "workspace", version: 1, data: large }))).toBeLessThanOrEqual(65_536);
  git("config", "--unset", "core.fsmonitor");
  git("config", "filter.untrusted.clean", executable);
  await expect(inspect({ path: root, action: "review" })).rejects.toMatchObject({ code: "forbidden" });
  await expect(access(marker)).rejects.toMatchObject({ code: "ENOENT" });
  git("config", "--unset", "filter.untrusted.clean");
  const outsideRef = join(outside, "external-ref");
  await writeFile(outsideRef, `${base}\n`);
  await symlink(outsideRef, join(root, ".git", "refs", "heads", "external-ref"));
  await expect(inspect({ path: root, action: "review" })).rejects.toMatchObject({ code: "forbidden" });
});

test("[CHAT-087] [PKIT-031] detached worktrees preserve caller data across races and receipt replay", async () => {
  await using f = await fixture();
  const { root, browser, base, git, journal, outside } = f;
  const marker = join(outside, "hook-ran"), hooks = join(outside, "hooks");
  await mkdir(hooks);
  await writeFile(join(hooks, "post-checkout"), `#!/bin/sh\ntouch '${marker}'\n`, { mode: 0o700 });
  git("config", "core.hooksPath", hooks);
  await writeFile(join(root, "tracked.txt"), "source edit\n");
  const input = { providerId: "pi", path: root, base, requestKey: "one" };
  const next = createWorktreeTool(journal);
  const [first, duplicate] = await Promise.all([next(browser, input), next(browser, input)]);
  expect(duplicate).toEqual(first);
  expect(first).toEqual({ path: join(dirname(root), `.chrona-worktree-${digestOf([input.providerId, input.requestKey]).slice(0, 32)}`), base });
  expect(git("symbolic-ref", "HEAD")).toBe("refs/heads/fixture");
  expect(git("worktree", "list", "--porcelain")).toContain(`HEAD ${base}\ndetached`);
  await expect(readFile(join(first.path, "tracked.txt"), "utf8")).resolves.toBe("at base\n");
  await expect(access(marker)).rejects.toMatchObject({ code: "ENOENT" });
  await writeFile(join(first.path, "tracked.txt"), "worktree edit\n");
  await expect(createWorktreeTool(journal)(browser, input)).resolves.toEqual(first);
  await expect(readFile(join(root, "tracked.txt"), "utf8")).resolves.toBe("source edit\n");
  await expect(readFile(join(first.path, "tracked.txt"), "utf8")).resolves.toBe("worktree edit\n");
  expect(await inspectWorkspace(browser, { path: first.path, action: "review" })).toMatchObject({ head: base, patch: expect.stringContaining("+worktree edit") });
  await expect(next(browser, { ...input, base: "1".repeat(40) })).rejects.toMatchObject({ code: "conflict" });
  await expect(next(browser, { ...input, requestKey: "stale", base: "1".repeat(40) })).rejects.toMatchObject({ code: "conflict" });
  const restricted = await createDirectoryBrowser(root, [root]);
  await expect(next(restricted, { ...input, requestKey: "denied" })).rejects.toMatchObject({ code: "forbidden" });
  const key = "collision";
  const other = join(dirname(root), `.chrona-worktree-${digestOf([input.providerId, key]).slice(0, 32)}`);
  await mkdir(other);
  await writeFile(join(other, "user.txt"), "keep\n");
  await expect(next(browser, { ...input, requestKey: key })).rejects.toMatchObject({ code: "conflict" });
  await expect(readFile(join(other, "user.txt"), "utf8")).resolves.toBe("keep\n");
  git("add", "tracked.txt");
  git("commit", "-qm", "source moved");
  await expect(createWorktreeTool(journal)(browser, input)).resolves.toEqual(first);
  const historical = await inspectWorkspace(browser, { path: root, action: "review", base });
  expect(historical).toMatchObject({ head: git("rev-parse", "HEAD"), patch: expect.stringContaining("+source edit") });
});


test("[CHAT-087] [PKIT-031] a finished Git checkout can reconcile an interrupted provider receipt", async () => {
  await using f = await fixture();
  const { root, browser, base, git, journal } = f;
  const input = { providerId: "pi", path: root, base, requestKey: "process-stopped-after-checkout" };
  const key = digestOf([input.providerId, input.requestKey]);
  const path = join(dirname(root), `.chrona-worktree-${key.slice(0, 32)}`);
  const digest = digestOf(input);
  const db = new Database(journal);
  try {
    db.exec("CREATE TABLE worktrees (key TEXT PRIMARY KEY, digest TEXT NOT NULL, identity TEXT)");
    db.query("INSERT INTO worktrees (key, digest) VALUES (?, ?)").run(key, digest);
  } finally { db.close(); }
  // Git's own lock reason is installed after a complete checkout. The provider process has not stored its outcome yet.
  git("worktree", "add", "--detach", "--lock", "--reason", `Chrona workspace ${digest}`, path, base);
  await writeFile(join(path, "after-checkout.txt"), "preserve across reconciliation\n");
  await expect(createWorktreeTool(journal)(browser, input)).resolves.toEqual({ path, base });
  await expect(readFile(join(path, "after-checkout.txt"), "utf8")).resolves.toBe("preserve across reconciliation\n");
  expect(git("worktree", "list", "--porcelain")).not.toContain("locked");
  await expect(createWorktreeTool(journal)(browser, input)).resolves.toEqual({ path, base });
});
