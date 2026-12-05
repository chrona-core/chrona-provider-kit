import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createDirectoryBrowser } from "./directories";
import { fileReadArgs, readBoundedFile, MAX_FILE_CHUNK_BYTES } from "./files";

test("bounded preview reads text and images inside the configured directory", async () => {
  const parent = await mkdtemp(join(tmpdir(), "chrona-preview-"));
  try {
    const root = join(parent, "workspace");
    await mkdir(root);
    const browser = await createDirectoryBrowser(root, [root]);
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
    const unrestricted = await createDirectoryBrowser(root);
    const outside = join(parent, "out.txt");
    expect(await readBoundedFile(unrestricted, fileReadArgs.parse({ path: outside }))).toMatchObject({ chunk: "outside" });
    expect(await readBoundedFile(unrestricted, fileReadArgs.parse({ path: "out.txt", baseDir: parent }))).toMatchObject({ chunk: "outside" });
    await expect(read({ path: "." })).rejects.toMatchObject({ code: "invalid" });
    await expect(read({ path: "missing" })).rejects.toMatchObject({ code: "not_found" });
  } finally { await rm(parent, { recursive: true, force: true }); }
});

test("bounded files cap source and escaped JSON bytes, and distinguish binary, empty and EOF", async () => {
  const directory = await mkdtemp(join(tmpdir(), "chrona-file-bytes-"));
  try {
    const browser = await createDirectoryBrowser(directory, [directory]);
    const read = (args: Parameters<typeof fileReadArgs.parse>[0]) => readBoundedFile(browser, fileReadArgs.parse(args));
    expect(fileReadArgs.safeParse({ path: "note", maxBytes: MAX_FILE_CHUNK_BYTES + 1 }).success).toBe(false);
    const text = '"'.repeat(MAX_FILE_CHUNK_BYTES) + "界";
    await writeFile(join(directory, "note"), text);
    let offset: number | null = 0;
    let joined = "";
    let revision: string | undefined;
    for (let page = 0; offset !== null && page < 10; page++) {
      const chunk = await read({ path: "note", offset, revision, maxBytes: MAX_FILE_CHUNK_BYTES });
      expect(chunk.bytesRead).toBeGreaterThan(0);
      expect(chunk.bytesRead).toBeLessThanOrEqual(MAX_FILE_CHUNK_BYTES);
      expect(Buffer.byteLength(JSON.stringify(chunk.chunk))).toBeLessThanOrEqual(48_000);
      expect(Buffer.byteLength(chunk.chunk!)).toBe(chunk.bytesRead);
      if (chunk.nextOffset !== null) expect(chunk.nextOffset).toBe(offset + chunk.bytesRead);
      joined += chunk.chunk;
      offset = chunk.nextOffset;
      revision = chunk.revision;
    }
    expect(offset).toBeNull();
    expect(joined).toBe(text);
    const size = Buffer.byteLength(text);
    await expect(read({ path: "note", offset: size - 3, maxBytes: 1 })).rejects.toMatchObject({ code: "invalid" });
    await expect(read({ path: "note", offset: size + 1 })).rejects.toMatchObject({ code: "invalid" });
    expect(await read({ path: "note", offset: size, revision })).toMatchObject({ kind: "text", bytesRead: 0, chunk: "", nextOffset: null, eof: true });
    await writeFile(join(directory, "empty"), "");
    await writeFile(join(directory, "binary"), Buffer.from([0, 1, 2]));
    for (const kind of ["empty", "binary"] as const) {
      const result = await read({ path: kind });
      expect(result).toMatchObject({ kind, encoding: "none", bytesRead: 0, nextOffset: null, eof: true });
      expect(result).not.toHaveProperty("chunk");
    }
  } finally { await rm(directory, { recursive: true, force: true }); }
});
