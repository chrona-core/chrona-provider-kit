import { z } from "zod";

const identity = z.object({
  name: z.string().min(1).max(128).regex(/^[^\s/\\\p{Cc}\p{Cf}]+$/u),
  source: z.enum(["skill", "extension", "prompt"]),
});
const command = z.strictObject({ ...identity.shape, description: z.string().max(500).optional() });
const emptyData = { commands: [] };
const emptyDataBytes = Buffer.byteLength(JSON.stringify(emptyData));
const envelopeBytes = Buffer.byteLength(JSON.stringify({ query: "commands", version: 1, data: emptyData })) - emptyDataBytes;
const maxDataBytes = 65_536 - envelopeBytes;
export const providerCommandsV1 = z.strictObject({ commands: z.array(command) }).refine(data =>
  Buffer.byteLength(JSON.stringify(data)) <= maxDataBytes, "Command directory exceeds inspection limit");
export type ProviderCommandsV1 = z.infer<typeof providerCommandsV1>;

export function commandDirectory(raw: unknown, clean: (text: string) => string): ProviderCommandsV1 {
  const commands: ProviderCommandsV1["commands"] = [];
  let bytes = emptyDataBytes;
  if (Array.isArray(raw)) {
    for (const item of raw) {
      const parsed = identity.safeParse(item);
      // Changing a command name could make it invoke a different command.
      if (!parsed.success || clean(parsed.data.name) !== parsed.data.name) continue;
      const description = typeof item.description === "string" ? clean(item.description).trim().slice(0, 500) : "";
      const entry = { ...parsed.data, ...(description ? { description } : {}) };
      bytes += Buffer.byteLength(JSON.stringify(entry)) + (commands.length ? 1 : 0);
      if (bytes > maxDataBytes) break;
      commands.push(entry);
    }
  }
  return { commands };
}
