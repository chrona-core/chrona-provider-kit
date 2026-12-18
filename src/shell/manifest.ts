import { z } from "zod";
import { moduleManifestSchema } from "../../internal/contracts/src/steward/index";

export type ProviderTool = { input: z.ZodObject; output: z.ZodType; readOnly?: true; visibility?: "kernel" | "owner" | "modules"; description?: string; agentTool?: false; agentCallable?: false; idempotent?: true };
type Manifest = z.input<typeof moduleManifestSchema>;
type Shape = Record<string, unknown>;

export function parameter(raw: unknown): Shape {
  const schema = raw as Shape;
  if (Array.isArray(schema.anyOf)) return { anyOf: schema.anyOf.map(parameter) };
  if (Array.isArray(schema.oneOf)) return { anyOf: schema.oneOf.map(parameter) };
  if (Array.isArray(schema.type)) return { anyOf: schema.type.map(type => parameter({ ...schema, type })) };
  if (schema.type === "object") return {
    type: "object", properties: Object.fromEntries(Object.entries(schema.properties ?? {}).map(([key, child]) => [key, parameter(child)])),
    required: schema.required ?? [], additionalProperties: Boolean(schema.additionalProperties),
  };
  if (schema.type === "array") return { type: "array", items: parameter(schema.items) };
  if (["string", "integer", "number", "boolean", "null"].includes(String(schema.type))) {
    return { type: schema.type === "integer" ? "number" : schema.type, ...(schema.enum ? { enum: schema.enum } : {}) };
  }
  throw new Error("Unsupported provider manifest input schema");
}

function outputSchema(raw: unknown): unknown {
  if (Array.isArray(raw)) return raw.map(outputSchema);
  if (!raw || typeof raw !== "object") return raw;
  const schema = raw as Shape;
  const output = Object.fromEntries(["type", "title", "description", "required", "enum", "const", "anyOf", "allOf", "items"]
    .filter(key => key in schema).map(key => [key, outputSchema(schema[key])]));
  if (Array.isArray(schema.oneOf)) output.anyOf = schema.oneOf.map(outputSchema);
  if (schema.properties) output.properties = Object.fromEntries(Object.entries(schema.properties).map(([key, value]) => [key, outputSchema(value)]));
  if (schema.additionalProperties !== undefined) output.additionalProperties = Boolean(schema.additionalProperties);
  return output;
}

export function providerManifest(base: Omit<Manifest, "tools" | "manifestVersion" | "version"> & { version?: string } & { tools?: Manifest["tools"] }, endpoints: Record<string, ProviderTool>) {
  return moduleManifestSchema.parse({
    manifestVersion: 1, version: "0.1.0", provides: { provider: "1.0.0" }, requires: { "kernel.agent": "^1.0.0" },
    ...base,
    tools: [...(base.tools ?? []), ...Object.entries(endpoints).map(([name, schema]) => {
      const { additionalProperties: _additional, ...parameters } = parameter(z.toJSONSchema(schema.input, { io: "input" }));
      return { name, ...(schema.visibility === "owner" ? {} : { contract: "provider" }), description: schema.description ?? name, visibility: [schema.visibility ?? "kernel"], parameters,
        output: outputSchema(z.toJSONSchema(schema.output)), ...(schema.readOnly ? { readOnly: true } : {}),
        ...(schema.agentTool === false ? { agentTool: false } : {}), ...(schema.agentCallable === false ? { agentCallable: false } : {}),
        ...(schema.idempotent ? { idempotent: true } : {}) };
    })],
  });
}
