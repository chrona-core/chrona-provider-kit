import { constants } from "node:fs";
import { open, realpath } from "node:fs/promises";
import { Readable } from "node:stream";
import { extname, isAbsolute, relative, resolve, sep, basename } from "node:path";
import { z } from "zod";
import { PreviewAccessError, ProviderError } from "../shell/operations";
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
  if (code === "ELOOP" || code === "EACCES" || code === "EPERM") throw new PreviewAccessError('permission_denied', 'File access denied');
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

export const previewPathArgs = fileReadArgs.pick({ path: true, baseDir: true });

export async function openPreviewPath(browser: DirectoryBrowser, args: z.infer<typeof previewPathArgs>) {
  if (args.path.includes("\0") || args.baseDir?.includes("\0")) throw new ProviderError("invalid", "Invalid file path");
  const allowed = (path: string) => browser.policy.mode === "unrestricted" ||
    browser.policy.allowedRoots.some(root => within(root, path));
  const candidate = isAbsolute(args.path) ? args.path : resolve(await browser.resolve(args.baseDir ?? browser.defaultCwd), args.path);
  const path = await realpath(candidate).catch(fileError);
  if (!allowed(path)) throw new PreviewAccessError('directory_restricted', 'File is outside the allowed roots');
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(fileError);
  try {
    const info = await handle.stat({ bigint: true });
    if (!info.isFile() && !info.isDirectory()) throw new ProviderError("forbidden", "Only regular files and directories can be previewed");
    const openedPath = process.platform === "linux" ? await realpath(`/proc/self/fd/${handle.fd}`).catch(fileError) : await realpath(path).catch(fileError);
    if (!allowed(openedPath) || openedPath !== path) throw new ProviderError("forbidden", "File path changed during open");
    return { handle, info, path };
  } catch (error) {
    await handle.close();
    throw error;
  }
}

async function previewHeader(handle: Awaited<ReturnType<typeof open>>, size: number) {
  const bytes = Buffer.alloc(Math.min(size, 512));
  return bytes.subarray(0, (await handle.read(bytes, 0, bytes.length, 0)).bytesRead);
}

export async function describePreviewPath(browser: DirectoryBrowser, args: z.infer<typeof previewPathArgs>) {
  const { handle, info, path } = await openPreviewPath(browser, args);
  try {
    if (info.isDirectory()) return { kind: "directory" as const, path, name: basename(path) || path };
    const size = Number(info.size), header = await previewHeader(handle, size);
    const image = imageMime(header, path);
    const kind = image ? "image" as const : looksBinary(header) ? "binary" as const : "text" as const;
    return { kind, path, name: basename(path), size, revision: fileRevision(info),
      mime: image ?? (kind === "text" ? "text/plain" : "application/octet-stream") };
  } finally { await handle.close(); }
}

export async function streamPreviewFile(browser: DirectoryBrowser, args: z.infer<typeof previewPathArgs>, revision: string, signal: AbortSignal, range?: string) {
  const { handle, info, path } = await openPreviewPath(browser, args);
  try {
    signal.throwIfAborted();
    if (!info.isFile() || fileRevision(info) !== revision) throw new ProviderError("conflict", "File changed during preview");
    const size = Number(info.size), header = await previewHeader(handle, size);
    const mime = imageMime(header, path) ?? (looksBinary(header) ? "application/octet-stream" : "text/plain; charset=utf-8");
    const headers = new Headers({ "content-type": mime, "cache-control": "private, no-store", "accept-ranges": "bytes",
      "x-content-type-options": "nosniff", "content-security-policy": "sandbox; default-src 'none'" });
    let start = 0, end = size - 1;
    if (range) {
      const match = /^bytes=(\d*)-(\d*)$/.exec(range);
      const first = match?.[1], last = match?.[2];
      if (first) { start = Number(first); if (last) end = Math.min(end, Number(last)); }
      else if (last && Number(last) > 0) start = Math.max(0, size - Number(last));
      else start = size;
      if (start >= size || end < start) {
        await handle.close();
        headers.set("content-range", `bytes */${size}`);
        return new Response(null, { status: 416, headers });
      }
      headers.set("content-range", `bytes ${start}-${end}/${size}`);
    }
    headers.set("content-length", String(end - start + 1));
    if (!size) {
      await handle.close();
      return new Response(null, { headers });
    }
    const stream = handle.createReadStream({ start, end, signal });
    return new Response(Readable.toWeb(stream) as unknown as ReadableStream<Uint8Array>, { status: range ? 206 : 200, headers });
  } catch (error) {
    await handle.close();
    throw error;
  }
}

export async function readBoundedFile(browser: DirectoryBrowser, args: FileReadArgs): Promise<FileReadResult> {
  const { handle, info, path } = await openPreviewPath(browser, args);
  try {
    if (info.isDirectory()) throw new ProviderError("invalid", "Expected a file, received a directory");
    const revision = fileRevision(info), size = Number(info.size);
    if (args.revision !== undefined && args.revision !== revision) throw new ProviderError("conflict", "File changed during preview");
    if (args.offset > size) throw new ProviderError("invalid", "Offset is beyond the end of the file");
    const header = await previewHeader(handle, size);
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
