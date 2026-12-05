import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import fc from "fast-check";
import { openTranscriptStore } from "./transcript-store";

const textItem = (text: string) => ({ kind: "text" as const, at: "fixture-time", text });

test("transcript replays converge on first-seen operation and sequence across reopening and paging", async () => {
  const event = fc.record({ operation: fc.constantFrom("run-a", "run-b", "run-c"), seq: fc.integer({ min: 1, max: 12 }),
    text: fc.stringOf(fc.constantFrom("a", "é", "界", "😀", '"', "\\", "\n"), { maxLength: 24 }) });
  await fc.assert(fc.asyncProperty(fc.array(event, { minLength: 1, maxLength: 40 }), fc.integer({ min: 1, max: 8 }), async (events, limit) => {
    const directory = await mkdtemp(join(tmpdir(), "chrona-transcript-replay-"));
    let store = openTranscriptStore(directory);
    try {
      const items = new Map<string, ReturnType<typeof textItem> & { id: string }>();
      for (const { operation, seq, text } of events) {
        const id = `${operation}:${seq}`;
        if (!items.has(id)) items.set(id, { ...textItem(text), id });
        store.append(operation, seq, textItem(text));
      }
      store.close();
      store = openTranscriptStore(directory);
      for (const { operation, seq } of events.toReversed()) store.append(operation, seq, textItem("changed replay"));
      const expected = [...items.values()];
      const paged = [];
      let cursor: string | null = null;
      for (let index = 0; index < expected.length; index++) {
        const page = store.page(limit, cursor ?? undefined);
        expect(page.items.length).toBeGreaterThan(0);
        expect(page.items.length).toBeLessThanOrEqual(limit);
        expect(page.gaps).toEqual([]);
        paged.push(...page.items);
        if (page.nextCursor !== null) expect(page.nextCursor).not.toBe(cursor);
        cursor = page.nextCursor;
        if (cursor === null) break;
      }
      expect(cursor).toBeNull();
      expect(paged).toEqual(expected);
      expect(store.tail(limit)).toEqual(expected.slice(-limit));
    } finally {
      store.close();
      await rm(directory, { recursive: true, force: true });
    }
  }), { numRuns: 35 });
});

test("transcript history caps page records and bytes, with progress across an oversized item", async () => {
  const directory = await mkdtemp(join(tmpdir(), "chrona-transcript-limits-"));
  const store = openTranscriptStore(directory);
  try {
    expect(store.page(300)).toEqual({ items: [], nextCursor: null, gaps: [] });
    expect(store.tail(300)).toEqual([]);
    expect(() => store.append("run-a", 0, textItem("invalid"))).toThrow();
    expect(() => store.append("run-a", 1, { ...textItem("unfinished"), partial: true })).toThrow("Partial text belongs to the live view");
    expect(() => store.page(0)).toThrow();
    expect(() => store.page(301)).toThrow();
    for (let seq = 1; seq <= 100; seq++) store.append("run-a", seq, textItem(`message ${seq}`));
    store.append("run-a", 101, textItem("界".repeat(65_536)));
    store.append("run-a", 102, textItem("last"));
    const first = store.page(300);
    expect(first.items.map(item => item.id)).toEqual(Array.from({ length: 100 }, (_, index) => `run-a:${index + 1}`));
    expect(first.gaps).toEqual([]);
    expect(first.nextCursor).not.toBeNull();
    const gap = store.page(1, first.nextCursor!);
    expect(gap.items).toEqual([]);
    expect(gap.gaps).toEqual([{ reason: "item_too_large" }]);
    expect(gap.nextCursor).toBeString();
    expect(gap.nextCursor).not.toBe(first.nextCursor);
    const last = { ...textItem("last"), id: "run-a:102" };
    expect(store.page(1, gap.nextCursor!)).toEqual({ items: [last], gaps: [], nextCursor: null });
    expect(store.tail(2)).toEqual([last]);
  } finally {
    store.close();
    await rm(directory, { recursive: true, force: true });
  }
});
