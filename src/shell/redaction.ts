import { redactSensitiveText } from "../../internal/logging/src/redaction";

export function redact(text: string, secrets: readonly string[] = [], limit = 2000) {
  const withoutSecrets = secrets.reduce((out, value) => value ? out.replaceAll(value, "[redacted]") : out, text);
  return redactSensitiveText(withoutSecrets, limit);
}

export function redactTranscript<T>(input: T, secrets: readonly string[]): T {
  if (typeof input === "string") return redact(input, secrets, input.length + 16) as T;
  if (Array.isArray(input)) return input.map(value => redactTranscript(value, secrets)) as T;
  if (input && typeof input === "object") {
    return Object.fromEntries(Object.entries(input).map(([key, value]) => [redact(key, secrets, key.length + 16),
      /^(authorization|api[-_]?key|token|password|secret)$/i.test(key) ? "[redacted]" : redactTranscript(value, secrets)])) as T;
  }
  return input;
}
