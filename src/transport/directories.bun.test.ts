import { expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDirectoryBrowser } from "./directories";
import { directoryListing } from "./remote-protocol";

test("directory browsing keeps canonical roots and filters hidden files, files and cross-root links", async () => {
  const parent = await mkdtemp(join(tmpdir(), "chrona-directories-"));
  try {
    const root = join(await realpath(parent), "root"), sibling = `${root}-sibling`;
    await mkdir(join(root, "project", ".git"), { recursive: true });
    await mkdir(join(root, ".hidden"));
    await mkdir(sibling);
    await writeFile(join(root, "note.txt"), "note");
    await symlink(sibling, join(root, "external"), "dir");
    await symlink(join(root, "project"), join(root, "alias"), "dir");
    const browser = await createDirectoryBrowser(root, [root, root]);
    const expected = { currentPath: root, parentPath: null, roots: [{ path: root, label: root }], truncated: false };
    expect(directoryListing.parse(await browser.list())).toEqual({ ...expected, entries: [
      { name: "alias", path: join(root, "project"), isGitRepo: true },
      { name: "project", path: join(root, "project"), isGitRepo: true },
    ] });
    expect(await browser.list(root, true, true)).toMatchObject({ entries: [
      { name: ".hidden", kind: "directory" }, { name: "alias", kind: "directory" },
      { name: "note.txt", kind: "file", isGitRepo: false }, { name: "project", kind: "directory" },
    ] });
    expect(await browser.list(join(root, "alias"))).toEqual({ ...expected, currentPath: join(root, "project"), parentPath: root, entries: [] });
    await expect(browser.list(sibling)).rejects.toMatchObject({ code: "forbidden", reason: "directory_restricted" });
    await expect(browser.resolve("project")).rejects.toMatchObject({ code: "invalid" });
    await expect(browser.resolve(join(root, "missing"))).rejects.toMatchObject({ code: "not_found" });
  } finally { await rm(parent, { recursive: true, force: true }); }
});

test.each([{ longNames: false, count: 200 }, { longNames: true, count: 145 }])(
  "directory listing bounds records and serialized UTF-8 bytes ($longNames)", async ({ longNames, count }) => {
    const directory = await mkdtemp(join(tmpdir(), "chrona-directory-limit-"));
    try {
      const browser = await createDirectoryBrowser(directory, [directory]);
      const names = Array.from({ length: count + 1 }, (_, index) => `${String(index).padStart(3, "0")}-${longNames ? "界".repeat(80) : "dir"}`);
      await Promise.all(names.slice(0, count).map(name => mkdir(join(directory, name))));
      const first = await browser.list();
      expect(first.entries.map(entry => entry.name)).toEqual(names.slice(0, first.entries.length));
      if (longNames) {
        expect(first.truncated).toBe(true);
        const nextName = names[first.entries.length]!;
        const nextEntry = { name: nextName, path: join(first.currentPath, nextName), isGitRepo: false };
        expect(Buffer.byteLength(JSON.stringify(first))).toBeLessThanOrEqual(65_536);
        expect(Buffer.byteLength(JSON.stringify({ ...first, entries: [...first.entries, nextEntry] }))).toBeGreaterThan(65_536);
      } else {
        expect(first.entries).toHaveLength(count);
        expect(first.truncated).toBe(false);
        await mkdir(join(directory, names[count]!));
        expect(await browser.list()).toEqual({ ...first, truncated: true });
      }
    } finally { await rm(directory, { recursive: true, force: true }); }
  },
);
