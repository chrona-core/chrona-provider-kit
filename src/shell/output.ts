import type { ProviderOutput } from "../../internal/contracts/src/steward/index";
import { providerText } from "../../internal/domain/src/steward/provider";

/** Coalesce UI text before crossing the process boundary. Completed items remain in the Provider transcript. */
export function createOutput(publish: (value: ProviderOutput) => Promise<unknown>, report: (error: unknown) => void,
  secrets: () => string[] = () => []) {
  let committed = "", current = "", sent = "", sequence = 0;
  let writing: Promise<void> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let dirty = false, failed = false;
  function flush(): Promise<void> {
    clearTimeout(timer);
    timer = undefined;
    if (writing) return writing;
    writing = (async () => {
      while (dirty && !failed) {
        dirty = false;
        const text = committed + safe(current, false);
        let from = 0;
        while (from < sent.length && sent[from] === text[from]) from++;
        // Do not split a character at the common prefix or IPC frame boundary.
        if (from > 0 && /[\uD800-\uDBFF]/.test(text[from - 1]!)) from--;
        if (sent === text) continue;
        const tail = text.slice(from);
        const parts = tail.match(/.{1,8000}/gsu) ?? [""];
        for (const part of parts) {
          const value = { sequence: ++sequence, from, text: part };
          try { await publish(value); }
          catch (error) { report(error); await publish(value); }
          from += part.length;
        }
        sent = text;
      }
    })().catch(error => { failed = true; report(error); }).finally(() => { writing = undefined; });
    return writing;
  }
  function safe(text: string, complete: boolean) {
    const keys = secrets().filter(Boolean);
    if (!complete) {
      // Buffer known secret prefixes and short sk- values until the redactor can recognize them.
      let hold = /\bsk-[\w-]{0,11}$/i.exec(text)?.[0].length ?? 0;
      for (const key of keys) for (let n = Math.min(text.length, key.length - 1); n > hold; n--) {
        if (text.endsWith(key.slice(0, n))) { hold = n; break; }
      }
      if (hold) text = text.slice(0, -hold);
    }
    return providerText(text, keys, Math.max(24_000, text.length * 2), true);
  }
  function changed() {
    dirty = true;
    if (!writing && !failed) timer ??= setTimeout(() => void flush(), 60);
  }
  function finish() {
    if (!current) return;
    committed += safe(current, true) + "\n\n";
    current = "";
    changed();
  }
  return {
    append(text: string) { current += text; changed(); },
    snapshot(text: string) { if (text) { current = text; changed(); } else finish(); },
    finish,
    async close() { finish(); await flush(); },
  };
}
