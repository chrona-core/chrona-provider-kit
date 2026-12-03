import { constants } from "node:fs";
import { open, realpath } from "node:fs/promises";
import { extname, isAbsolute, relative, resolve, sep, basename } from "node:path";
import { z } from "zod";
import { ProviderError } from "../shell/operations";
import type { DirectoryBrowser } from "./directories";

export const MAX_FILE_CHUNK_BYTES = 32_768;
export const fileReadArgs = z.strictObject({
  path: z.string().min(1).max(4096), baseDir: z.string().min(1).max(4096).optional(),
  offset: z.number().int().min(0).max(1024 ** 3).default(0),
  maxBytes: z.number().int().min(1).max(MAX_FILE_CHUNK_BYTES).default(MAX_FILE_CHUNK_BYTES),
  encoding: z.enum(["auto", "base64"]).default("auto"),
  revision: z.string().max(160).optional(),
});
export const fileReadResult = z.strictObject({
  resolvedPath: z.string(), name: z.string(), size: z.number().int().nonnegative(), mtime: z.string(), revision: z.string(),
  kind: z.enum(["text", "image", "binary", "empty"]), mime: z.string(), encoding: z.enum(["utf8", "base64", "none"]),
  offset: z.number().int().nonnegative(), bytesRead: z.number().int().nonnegative(),
  nextOffset: z.number().int().nonnegative().nullable(), eof: z.boolean(), chunk: z.string().optional(),
});
export type FileReadArgs = z.infer<typeof fileReadArgs>;
export type FileReadResult = z.infer<typeof fileReadResult>;

function within(root: string, path: string) {
  const suffix = relative(root, path);
  return suffix !== ".." && !suffix.startsWith(`..${sep}`) && !isAbsolute(suffix);
}

function fileError(error: unknown): never {
  const code = (error as NodeJS.ErrnoException).code;
  if (code === "ENOENT" || code === "ENOTDIR") throw new ProviderError("not_found", "File was not found");
  if (code === "ELOOP" || code === "EACCES" || code === "EPERM") throw new ProviderError("forbidden", "File access denied");
  throw error;
}

function imageMime(head: Buffer, path: string) {
  const ascii = (start: number, end: number) => head.toString("ascii", start, end);
  const hex = head.subarray(0, 8).toString("hex");
  if (hex === "89504e470d0a1a0a") return "image/png";
  if (hex.startsWith("ffd8ff")) return "image/jpeg";
  if (ascii(0, 6) === "GIF87a" || ascii(0, 6) === "GIF89a") return "image/gif";
  if (ascii(0, 4) === "RIFF" && ascii(8, 12) === "WEBP") return "image/webp";
  if (ascii(4, 8) === "ftyp" && /avif|avis/.test(ascii(8, 32))) return "image/avif";
  if (ascii(0, 2) === "BM") return "image/bmp";
  if (hex.startsWith("00000100")) return "image/x-icon";
  if (extname(path).toLowerCase() === ".svg" && /^\s*(?:<\?xml[^>]*>\s*)?(?:<!--[\s\S]*?-->\s*)*<svg(?:\s|\/?>)/.test(head.toString("utf8"))) return "image/svg+xml";
}

function looksBinary(bytes: Buffer) {
  let controls = 0;
  for (const byte of bytes) {
    if (byte === 0) return true;
    if (byte < 32 && byte !== 9 && byte !== 10 && byte !== 13 && byte !== 27) controls++;
  }
  return controls > bytes.length / 10;
}

function fileRevision(info: { dev: bigint; ino: bigint; size: bigint; mtimeNs: bigint; ctimeNs: bigint }) {
  return [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].join(":");
}

export async function readBoundedFile(browser: DirectoryBrowser, args: FileReadArgs): Promise<FileReadResult> {
  if (args.path.includes("\0") || args.baseDir?.includes("\0")) throw new ProviderError("invalid", "Invalid file path");
  const roots = browser.policy.mode === "restricted" ? browser.policy.allowedRoots : [browser.defaultCwd];
  const allowed = (path: string) => roots.some(root => within(root, path));
  const candidate = isAbsolute(args.path) ? args.path : resolve(await browser.resolve(args.baseDir ?? browser.defaultCwd), args.path);
  const path = await realpath(candidate).catch(fileError);
  if (!allowed(path)) throw new ProviderError("forbidden", "File is outside the allowed roots");
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(fileError);
  try {
    const info = await handle.stat({ bigint: true });
    if (info.isDirectory()) throw new ProviderError("invalid", "Expected a file, received a directory");
    if (!info.isFile()) throw new ProviderError("forbidden", "Only regular files can be previewed");
    const openedPath = process.platform === "linux" ? await realpath(`/proc/self/fd/${handle.fd}`).catch(fileError) : await realpath(path).catch(fileError);
    if (!allowed(openedPath) || openedPath !== path) throw new ProviderError("forbidden", "File path changed during open");
    const revision = fileRevision(info), size = Number(info.size);
    if (args.revision !== undefined && args.revision !== revision) throw new ProviderError("conflict", "File changed during preview");
    if (args.offset > size) throw new ProviderError("invalid", "Offset is beyond the end of the file");
    const head = Buffer.alloc(Math.min(size, 512));
    const header = head.subarray(0, (await handle.read(head, 0, head.length, 0)).bytesRead);
    const mime = imageMime(header, path);
    const buffer = Buffer.alloc(Math.min(size - args.offset, args.maxBytes));
    const bytes = buffer.subarray(0, (await handle.read(buffer, 0, buffer.length, args.offset)).bytesRead);
    if (fileRevision(await handle.stat({ bigint: true })) !== revision) throw new ProviderError("conflict", "File changed during preview");
    const kind = !size ? "empty" : mime ? "image" : looksBinary(header) || looksBinary(bytes) ? "binary" : "text";
    if (args.encoding === "base64" && kind !== "image") throw new ProviderError("invalid", "Base64 is available only for recognized images");
    const encoding = kind === "image" ? "base64" : kind === "text" ? "utf8" : "none";
    let bytesRead = encoding === "none" ? 0 : bytes.length;
    if (encoding === "utf8") {
      // Bound JSON encoding as well as the source read. Streaming decode omits a trailing partial code point.
      const limit = Buffer.byteLength(JSON.stringify(bytes.toString("utf8"))) > 48_000 ? Math.min(bytes.length, 8_000) : bytes.length;
      bytesRead = limit;
      if (args.offset + bytesRead < size && bytesRead) {
        let lead = bytesRead - 1;
        while (lead > 0 && (bytes[lead]! & 0xc0) === 0x80) lead--;
        const first = bytes[lead]!;
        const width = first >= 0xf0 && first <= 0xf4 ? 4 : first >= 0xe0 && first <= 0xef ? 3 : first >= 0xc2 && first <= 0xdf ? 2 : 1;
        if (lead + width > bytesRead) bytesRead = lead;
      }
      if (!bytesRead && bytes.length) throw new ProviderError("invalid", "Requested chunk is too small for a UTF-8 character");
    }
    const eof = encoding === "none" || args.offset + bytesRead >= size;
    return { resolvedPath: path, name: basename(path), size, mtime: info.mtime.toISOString(), revision, kind,
      mime: mime ?? (kind === "text" ? "text/plain" : "application/octet-stream"), encoding, offset: args.offset, bytesRead,
      nextOffset: eof ? null : args.offset + bytesRead, eof, ...(encoding === "none" ? {} : { chunk: bytes.subarray(0, bytesRead).toString(encoding) }) };
  } finally { await handle.close(); }
}
