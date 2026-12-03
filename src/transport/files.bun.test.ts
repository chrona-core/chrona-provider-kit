import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createDirectoryBrowser } from "./directories";
import { fileReadArgs, readBoundedFile } from "./files";

test("bounded preview reads text and images inside the configured directory", async () => {
  const parent = await mkdtemp(join(tmpdir(), "chrona-preview-"));
  try {
    const root = join(parent, "workspace");
    await mkdir(root);
    const browser = await createDirectoryBrowser(root);
    const read = (args: Parameters<typeof fileReadArgs.parse>[0]) => readBoundedFile(browser, fileReadArgs.parse(args));
    const text = "a".repeat(32_767) + "中文\n";
    await writeFile(join(root, "text.log"), text);
    const first = await read({ path: "text.log" });
    const second = await read({ path: "text.log", offset: first.nextOffset, revision: first.revision });
    expect(first.nextOffset).toBe(32_767);
    expect(first.chunk! + second.chunk!).toBe(text);
    await expect(read({ path: "text.log", encoding: "base64" })).rejects.toMatchObject({ code: "invalid" });
    await writeFile(join(root, "text.log"), "changed");
    await expect(read({ path: "text.log", revision: first.revision })).rejects.toMatchObject({ code: "conflict" });
    const png = Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), Buffer.alloc(36_000)]);
    await writeFile(join(root, "shot.png"), png);
    const a = await read({ path: "shot.png" });
    const b = await read({ path: "shot.png", offset: a.nextOffset, revision: a.revision, encoding: "base64" });
    expect(a.mime).toBe("image/png");
    expect(Buffer.concat([Buffer.from(a.chunk!, "base64"), Buffer.from(b.chunk!, "base64")])).toEqual(png);
    await writeFile(join(root, "drawing.svg"), '<svg xmlns="http://www.w3.org/2000/svg"/>');
    expect(await read({ path: "drawing.svg" })).toMatchObject({ mime: "image/svg+xml", encoding: "base64" });
    await writeFile(join(parent, "out.txt"), "outside");
    await symlink(join(parent, "out.txt"), join(root, "link"));
    await expect(read({ path: "link" })).rejects.toMatchObject({ code: "forbidden" });
    await expect(read({ path: "." })).rejects.toMatchObject({ code: "invalid" });
    await expect(read({ path: "missing" })).rejects.toMatchObject({ code: "not_found" });
  } finally { await rm(parent, { recursive: true, force: true }); }
});
