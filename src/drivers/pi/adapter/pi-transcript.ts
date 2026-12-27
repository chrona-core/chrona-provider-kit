import { createHash } from 'node:crypto';
import { open, readdir, type FileHandle } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { runtimeBatchDetailsSchema, type ProviderTranscriptItem } from "../../../../internal/contracts/src/steward/index";
import { transcriptRedactor, PI_TRANSCRIPT_MAX_BYTES } from "./transcript-redaction";
import { piSubagentCompletions } from "./subagent-transcript";

export { PI_TRANSCRIPT_MAX_BYTES } from "./transcript-redaction";
const READ_BYTES = 1024 * 1024;
const cursorSchema = z.object({
  v: z.literal(1), file: z.string().min(1).max(8192), identity: z.string().max(128),
  offset: z.number().int().nonnegative().safe(), size: z.number().int().nonnegative().safe(), item: z.number().int().min(0).max(READ_BYTES), skip: z.boolean(),
}).strict();
type Cursor = z.infer<typeof cursorSchema>;
export type PiTranscriptGap = { file: string; offset: number; bytes: number; reason: "record_too_large" | "item_too_large" | "malformed_record"; item?: number };
export type PiTranscriptPage = { items: ProviderTranscriptItem[]; nextCursor: string | null; gaps: PiTranscriptGap[] };
export type PiTranscriptPageInput = { sessionDir: string; limit: number; cursor?: string; followFile?: string };
function failure(code: "too_large" | "invalid" | "cursor_expired") {
  return Object.assign(new Error(`Pi transcript ${code}`), { code });
}
function encode(cursor: Cursor) {
  const value = Buffer.from(JSON.stringify(cursor)).toString("base64url");
  if (value.length > 16384) throw failure("too_large");
  return value;
}
function validateLimit(limit: number) {
  if (!Number.isInteger(limit) || limit < 1 || limit > 300) throw failure("invalid");
}
function decode(value: string): Cursor {
  try {
    if (value.length > 16384 || !/^[\w-]+$/.test(value)) throw failure("invalid");
    return cursorSchema.parse(JSON.parse(Buffer.from(value, "base64url").toString("utf8")));
  } catch { throw failure("invalid"); }
}
async function filesIn(sessionDir: string, followFile?: string) {
  return (await readdir(sessionDir, { recursive: followFile === undefined }).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return [] as string[];
    throw error;
  })).filter(name => name.endsWith(".jsonl") && (followFile === undefined || name === followFile)).sort();
}

type Block = { id?: string; type?: string; text?: string; thinking?: string; redacted?: boolean; name?: string; arguments?: unknown };
type Entry = { type?: string; timestamp?: string; message?: { stopReason?: string; role?: string; content?: (Block | null)[] | string; toolName?: string; toolCallId?: string; isError?: boolean; details?: unknown } };
type Redact = ReturnType<typeof transcriptRedactor>;

// A boundary inside a turn must not hide the retained suffix of that turn.
// Use the most recent complete assistant message before the kept user input.
export async function lastCompactedMessage(sessionDir: string, file: string, firstKept: string) {
  const handle = await open(join(sessionDir, file), 'r');
  try {
    const stat = await handle.stat(), redact = transcriptRedactor();
    let last: number | undefined, complete: number | undefined;
    for (let base = 0; base < stat.size;) {
      const data = await readWindow(handle, base, stat.size);
      let start = 0;
      for (const { end, gap } of segments(data, base + data.length === stat.size, false, false)) {
        if (gap) return;
        const offset = base + start;
        const entry = JSON.parse(data.toString('utf8', start, end)) as Entry & { id?: string };
        start = end;
        const message = entry.type === 'message' ? entry.message : undefined;
        if (message?.role === 'user') complete = last;
        if (entry.id === firstKept) {
          if (complete === undefined) return;
          // A projected message may still be replaced by an oversized-item gap.
          const state: Cursor = { v: 1, file, identity: `${stat.dev}:${stat.ino}`, offset: complete, size: stat.size, item: 0, skip: false };
          const page = scanPage(await readWindow(handle, complete, stat.size), state, stat.size, null, 1, false);
          const item = page.items[0];
          return item && 'messageId' in item ? item.messageId : undefined;
        }
        if (message?.role === 'assistant') {
          if (message.stopReason === 'aborted' || message.stopReason === 'error') last = complete;
          else if (items(entry, `${file}:${offset}`, redact).length) last = offset;
        }
      }
      base += start;
    }
  } finally { await handle.close(); }
}

// Pi persists plugin-private arguments and child details. Only project fields the transcript uses.
const piBatchDetailsSchema = runtimeBatchDetailsSchema.strip().extend({
  items: runtimeBatchDetailsSchema.shape.items.element.strip().array().min(1).max(32),
});
function projectBatchDetails(result: Extract<ProviderTranscriptItem, { kind: "result" }>, details: unknown, redact: Redact) {
  const parsed = piBatchDetailsSchema.safeParse(details);
  if (!parsed.success) return undefined;
  const batch = parsed.data;
  const failed = batch.items.filter(item => item.isError).length;
  if (batch.total !== batch.items.length || batch.failed !== failed || batch.succeeded !== batch.total - failed ||
    result.error !== (failed > 0) || batch.items.some((item, index) => item.index !== index)) return undefined;
  const projection = { ...batch, items: batch.items.map(item => ({ ...item, resultText: redact(item.resultText, Number.MAX_SAFE_INTEGER) })) };
  // Leave room for source IDs, cursor metadata and later masking. Keep the original text even if the projection is too large.
  if (projection.items.some(item => item.resultText.length > 50 * 1024) ||
    Buffer.byteLength(JSON.stringify({ ...result, batchDetails: projection })) > 128 * 1024) return undefined;
  return projection;
}

function items(entry: Entry, messageId: string, redact: Redact): ProviderTranscriptItem[] {
  const message = entry.message, at = entry.timestamp ?? "";
  if (entry.type !== "message" || !message) return [];
  const blocks = typeof message.content === "string" ? [{ type: "text", text: message.content }] : Array.isArray(message.content) ? message.content.filter((block): block is Block => block !== null && typeof block === "object") : [];
  if (message.role === "user") {
    const text = blocks.filter(block => block.type === "text").map(block => block.text ?? "").join("\n");
    return text ? [{ at, kind: "user", inputDigest: createHash("sha256").update(text).digest("hex") }] : [];
  }
  if (message.role === "assistant") return blocks.flatMap<ProviderTranscriptItem>(block => {
    if (block.type === "thinking" && !block.redacted && typeof block.thinking === "string" && block.thinking.trim())
      return [{ at, kind: "text", thinking: true, text: block.thinking, messageId }];
    if (block.type === "text" && block.text?.trim()) return [{ at, kind: "text", text: block.text, messageId }];
    if (block.type === "toolCall" && block.name) return [{ at, kind: "tool", tool: block.name,
      ...(message.stopReason === 'aborted' || message.stopReason === 'error'
        ? { toolPhase: 'interrupted' as const, args: '{}' } : { args: JSON.stringify(block.arguments ?? {}) }), messageId, ...(typeof block.id === "string" && block.id ? { callId: block.id } : {}) }];
    return [];
  });
  if (message.role !== "toolResult") return [];
  const result: Extract<ProviderTranscriptItem, { kind: "result" }> = { at, kind: "result", tool: message.toolName ?? "", text: blocks.filter(block => block.type === "text").map(block => block.text ?? "").join("\n"), error: message.isError === true, ...(typeof message.toolCallId === "string" && message.toolCallId ? { callId: message.toolCallId } : {}) };
  const batchDetails = result.tool === "tool_batch" ? projectBatchDetails(result, message.details, redact) : undefined;
  return [batchDetails ? { ...result, batchDetails } : result];
}
function parse(line: Buffer, file: string, offset: number, redact: Redact): ProviderTranscriptItem[] | null {
  let entry: Entry | null;
  try { entry = JSON.parse(line.toString("utf8")) as Entry | null; }
  catch (error) {
    console.error(JSON.stringify({ component: "pi-transcript", event: "malformed_record", file, offset, bytes: line.length,
      error: error instanceof SyntaxError ? "Invalid JSON record" : String(error) }));
    return null;
  }
  const recordId = `${file}:${offset}`;
  if (!entry || typeof entry !== "object") return [];
  if (entry.type === "custom_message") {
    return piSubagentCompletions(entry, entry.timestamp ?? "", recordId, value => redact(value, Number.MAX_SAFE_INTEGER));
  }
  // Keep existing text and tool IDs stable when replaying older sessions.
  let index = 0, thought = 0;
  return items(entry, recordId, redact).map(item => {
    if (item.kind === "user") return { ...item, id: `${recordId}:user` };
    const id = item.kind === "text" && item.thinking ? `${recordId}:thinking:${thought++}` : `${recordId}:${index++}`;
    return item.kind === "tool" ? { ...item, id, args: redact(item.args, Number.MAX_SAFE_INTEGER) }
      : { ...item, id, text: redact(item.text, Number.MAX_SAFE_INTEGER) };
  });
}


/** Source ranges end at record boundaries; only oversized ranges may continue. */
function* segments(data: Buffer, eof: boolean, skipping: boolean, follow: boolean) {
  for (let offset = 0; offset < data.length;) {
    const newline = data.indexOf(10, offset), end = newline < 0 ? data.length : newline + 1;
    const unfinished = newline < 0 && (!eof || follow);
    const gap = skipping || (unfinished && offset === 0 && data.length === READ_BYTES);
    // Retry an ordinary record from its start after the next read or append.
    if (unfinished && !gap) return;
    skipping = gap && unfinished;
    yield { end, gap, skip: skipping };
    offset = end;
  }
}
async function readWindow(handle: FileHandle, offset: number, size: number) {
  const buffer = Buffer.alloc(Math.min(READ_BYTES, size - offset));
  const { bytesRead } = await handle.read(buffer, 0, buffer.length, offset);
  if (bytesRead !== buffer.length) throw failure("cursor_expired");
  return buffer;
}
function scanPage(data: Buffer, state: Cursor, size: number, nextFileCursor: string | null, limit: number, follow: boolean): PiTranscriptPage {
  const page: PiTranscriptPage = { items: [], gaps: [], nextCursor: null };
  const file = state.file, eof = state.offset + data.length >= size;
  function continuation(offset: number, item: number, skip: boolean) {
    // A live reader retains the end-of-file position for the next append.
    return follow || state.offset + offset < size || item || skip
      ? encode({ ...state, size, offset: state.offset + offset, item, skip }) : nextFileCursor;
  }
  const overhead = (nextCursor: string | null) => Buffer.byteLength(JSON.stringify({ items: [], gaps: [], nextCursor }));
  const redact = transcriptRedactor();
  let offset = 0, used = 0, blockIndex = state.item, skipping = state.skip;
  function add(value: ProviderTranscriptItem | PiTranscriptGap, nextCursor: string | null, gap = false) {
    const bytes = Buffer.byteLength(JSON.stringify(value)) + 1;
    if (used + bytes + overhead(nextCursor) > PI_TRANSCRIPT_MAX_BYTES || page.items.length + page.gaps.length >= limit) return false;
    used += bytes;
    if (gap) page.gaps.push(value as PiTranscriptGap); else page.items.push(value as ProviderTranscriptItem);
    return true;
  }
  for (const segment of segments(data, eof, skipping, follow)) {
    const { end, gap, skip } = segment;
    if (gap) {
      const gap: PiTranscriptGap = { file, offset: state.offset + offset, bytes: end - offset, reason: "record_too_large" };
      if (!add(gap, continuation(end, 0, skip), true)) break;
      skipping = skip; offset = end; blockIndex = 0;
      continue;
    }
    const normalized = parse(data.subarray(offset, end), file, state.offset + offset, redact);
    if (normalized === null) {
      if (!add({ file, offset: state.offset + offset, bytes: end - offset, reason: "malformed_record" }, continuation(end, 0, false), true)) break;
      offset = end; blockIndex = 0;
      continue;
    }
    for (; blockIndex < normalized.length; blockIndex++) {
      const item = normalized[blockIndex];
      const bytes = Buffer.byteLength(JSON.stringify(item));
      const nextCursor = blockIndex + 1 < normalized.length ? continuation(offset, blockIndex + 1, false) : continuation(end, 0, false);
      const added = bytes + 1 + overhead(nextCursor) > PI_TRANSCRIPT_MAX_BYTES
        ? add({ file, offset: state.offset + offset, bytes, reason: "item_too_large", item: blockIndex }, nextCursor, true)
        : add(item, nextCursor);
      if (!added) break;
    }
    if (blockIndex < normalized.length) break;
    if (used + overhead(continuation(end, 0, false)) > PI_TRANSCRIPT_MAX_BYTES) break;
    offset = end; blockIndex = 0;
  }
  page.nextCursor = continuation(offset, blockIndex, skipping);
  return page;
}

/**
 * Forward paging over complete normalized items. A page scans at most 1 MiB of
 * one file, so even ignored records cannot monopolize the SDK's event queue.
 * Byte offsets refer to the source JSONL; an oversized record is skipped with
 * explicit gap ranges, never a partial UTF-8 string or a clipped tool result.
 */
function openCursorFile(path: string, continuing: boolean) {
  return open(path, "r").catch((error: NodeJS.ErrnoException) => {
    if (continuing && error.code === "ENOENT") throw failure("cursor_expired");
    throw error;
  });
}
export async function piTranscriptPage({ sessionDir, limit, cursor, followFile }: PiTranscriptPageInput): Promise<PiTranscriptPage> {
  validateLimit(limit);
  const files = await filesIn(sessionDir, followFile), position = cursor === undefined ? undefined : decode(cursor);
  const fileIndex = position ? files.indexOf(position.file) : 0;
  if (position && fileIndex < 0) throw failure("cursor_expired");
  const page: PiTranscriptPage = { items: [], nextCursor: null, gaps: [] };
  if (!files.length) return page;
  const file = files[fileIndex];
  const handle = await openCursorFile(join(sessionDir, file), position !== undefined);
  try {
    const stat = await handle.stat(), identity = `${stat.dev}:${stat.ino}`;
    const state: Cursor = position ?? { v: 1, file, identity, offset: 0, size: stat.size, item: 0, skip: false };
    if (state.identity !== identity || state.offset > stat.size || stat.size < state.size) throw failure("cursor_expired");
    const data = await readWindow(handle, state.offset, stat.size);
    let nextFileCursor: string | null = null;
    if (fileIndex + 1 < files.length) {
      const nextFile = files[fileIndex + 1], next = await openCursorFile(join(sessionDir, nextFile), position !== undefined);
      try {
        const nextStat = await next.stat();
        nextFileCursor = encode({ v: 1, file: nextFile, identity: `${nextStat.dev}:${nextStat.ino}`, offset: 0, size: nextStat.size, item: 0, skip: false });
      } finally { await next.close(); }
    }
    return scanPage(data, state, stat.size, nextFileCursor, limit, followFile !== undefined);
  } finally { await handle.close(); }
}


function transcriptTail(limit: number) {
  const entries: { item: ProviderTranscriptItem; bytes: number }[] = [];
  let bytes = 2, count = 0;
  return {
    append(items: ProviderTranscriptItem[]) {
      for (const item of items) {
        count++;
        const size = Buffer.byteLength(JSON.stringify(item)) + 1;
        entries.push({ item, bytes: size }); bytes += size;
        while (entries.length && (entries.length > limit || bytes > PI_TRANSCRIPT_MAX_BYTES)) bytes -= entries.shift()!.bytes;
      }
    },
    result(sourceOmitted = false): ProviderTranscriptItem[] {
      if (!sourceOmitted && (entries.length === count || (limit === 1 && entries.length === 1))) return entries.map(entry => entry.item);
      // The legacy array has no gap field. Reserve one item for an explicit
      // notice so ordinary transcript readers can still display a usable tail.
      const sourceNotice = sourceOmitted ? "Earlier source content was not inspected; only a recent complete-record window was read. " : "";
      const notice = (): ProviderTranscriptItem => ({ id: "pi:transcript-tail-truncated", at: "", kind: "text", text: `[Pi transcript gap] ${sourceNotice}${count - entries.length} inspected items omitted from this bounded tail. Request page:true and follow nextCursor for forward pages; oversized items are reported as gaps.` });
      while (entries.length && (entries.length >= limit || bytes + Buffer.byteLength(JSON.stringify(notice())) + 1 > PI_TRANSCRIPT_MAX_BYTES)) bytes -= entries.shift()!.bytes;
      return [notice(), ...entries.map(entry => entry.item)];
    },
  };
}

/** Read only the recent source window, plus one byte to verify its record boundary. */
async function recentSource(sessionDir: string) {
  const files = await filesIn(sessionDir), chunks: { data: Buffer; file: string; offset: number }[] = [];
  let remaining = READ_BYTES, omitted = false;
  for (let index = files.length - 1; index >= 0; index--) {
    if (!remaining) { omitted = true; break; }
    const handle = await open(join(sessionDir, files[index]), "r");
    try {
      const stat = await handle.stat(), length = Math.min(remaining, stat.size), start = stat.size - length;
      const buffer = Buffer.alloc(length + (start > 0 ? 1 : 0));
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, Math.max(0, start - 1));
      if (bytesRead !== buffer.length) throw failure("cursor_expired");
      remaining -= length;
      let data = buffer;
      if (start > 0) {
        omitted = true;
        // Never decode a suffix beginning inside a JSON record or UTF-8 code point.
        const newline = buffer.indexOf(10);
        data = newline < 0 ? buffer.subarray(buffer.length) : buffer.subarray(newline + 1);
      }
      chunks.push({ data, file: files[index], offset: Math.max(0, start - 1) + buffer.length - data.length });
    } finally { await handle.close(); }
  }
  return { chunks: chunks.reverse(), omitted };
}

/**
 * Legacy tail contract. Bound source scanning to a recent 1 MiB window and
 * retained JSON bytes, with an explicit notice for unread source or items.
 * User content is represented only by a digest for locating applied inputs.
 */
export async function piTranscript({ sessionDir, limit }: { sessionDir: string; limit: number }): Promise<ProviderTranscriptItem[]> {
  validateLimit(limit);
  const tail = transcriptTail(limit), source = await recentSource(sessionDir);
  const redact = transcriptRedactor();
  for (const chunk of source.chunks) {
    const { data, file } = chunk;
    for (let offset = 0; offset < data.length;) {
      const newline = data.indexOf(10, offset), end = newline < 0 ? data.length : newline + 1;
      const parsed = parse(data.subarray(offset, end), file, chunk.offset + offset, redact);
      tail.append(parsed ?? [{ id: `${file}:${chunk.offset + offset}:gap`, at: "", kind: "text", text: "[Pi transcript gap] malformed_record" }]);
      offset = end;
    }
  }
  return tail.result(source.omitted);
}
