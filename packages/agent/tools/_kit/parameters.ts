import { Type } from "@earendil-works/pi-ai";
import type { ConnectorTool } from "@rakazo/adapter-kit";
import {
  normalizeOpenAiToolParameters,
  openAiToolParametersNeedNormalization,
} from "@rakazo/adapters/modules/openai-tool-parameters";
import { getLogger } from "@rakazo/logging";

// A tool's parameters and exposed name as Pi offers them (plan step 5, workstream C), moved out of
// pi-runtime.ts unchanged so the runner's factory and the old bridge read one copy.

// Pi forwards these names to OpenAI Responses, whose function-name contract is
// ^[a-zA-Z0-9_-]+$ with a maximum length of 64 characters.
const AGENT_TOOL_NAME_PATTERN = /^[a-zA-Z0-9_-]+$/;
const MAX_AGENT_TOOL_NAME_LENGTH = 64;
const FALLBACK_AGENT_TOOL_NAME = "connector_tool";

/**
 * Normalize connector names only at the boundary where they are exposed to Pi.
 * Connector execution continues to use the original name captured by toAgentTool.
 */
export function normalizeAgentToolName(name: string): string {
  if (isProviderSafeAgentToolName(name)) return name;
  const normalized = name
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-zA-Z0-9_-]+/g, "_")
    .replace(/^_+|_+$/g, "");
  return (normalized || FALLBACK_AGENT_TOOL_NAME).slice(0, MAX_AGENT_TOOL_NAME_LENGTH);
}

/**
 * Return one valid, unique model-facing name per connector tool.
 * Existing valid names are reserved first so sanitizing a connector cannot
 * rename or shadow a builtin tool with the same valid name.
 */
export function normalizeAgentToolNames(tools: readonly ConnectorTool[]): string[] {
  const reservedValidNames = new Set(
    tools.filter((tool) => isProviderSafeAgentToolName(tool.name)).map((tool) => tool.name),
  );
  const usedNames = new Set<string>();

  return tools.map((tool) => {
    const base = normalizeAgentToolName(tool.name);
    const originalIsValid = isProviderSafeAgentToolName(tool.name);
    let candidate = base;

    if (usedNames.has(candidate) || (!originalIsValid && reservedValidNames.has(candidate))) {
      candidate = withToolNameSuffix(base, stableToolNameHash(tool.name));
    }

    let suffix = 2;
    while (usedNames.has(candidate) || (!originalIsValid && reservedValidNames.has(candidate))) {
      candidate = withToolNameSuffix(base, `${stableToolNameHash(tool.name)}_${suffix}`);
      suffix += 1;
    }

    usedNames.add(candidate);
    return candidate;
  });
}

function isProviderSafeAgentToolName(name: string): boolean {
  return AGENT_TOOL_NAME_PATTERN.test(name) && name.length <= MAX_AGENT_TOOL_NAME_LENGTH;
}

function withToolNameSuffix(base: string, suffix: string): string {
  const suffixWithSeparator = `_${suffix}`;
  const prefixLength = Math.max(1, MAX_AGENT_TOOL_NAME_LENGTH - suffixWithSeparator.length);
  return `${base.slice(0, prefixLength)}${suffixWithSeparator}`;
}

function stableToolNameHash(name: string): string {
  let hash = 2166136261;
  for (const character of name) {
    hash ^= character.codePointAt(0) ?? 0;
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(36);
}

/** Build AgentTool.parameters for a connector tool, including OpenAI wire fidelity. */
export function parametersFor(tool: ConnectorTool) {
  const builtin = builtinParameters(tool);
  const schema = builtin
    ? withDeclaredDescriptions(builtin, tool.inputSchema)
    : safeJsonSchemaParameters(tool);
  // Type.Union (top-level oneOf/anyOf) serializes without type/properties, and
  // Anthropic rejects a root union, so it is flattened into one object schema.
  // Re-wrap only when needed so Type.Object schemas keep TypeBox Kind metadata.
  if (!openAiToolParametersNeedNormalization(schema)) return schema;
  return Type.Unsafe(
    normalizeOpenAiToolParameters(JSON.parse(JSON.stringify(schema))),
  ) as unknown as ReturnType<typeof Type.Object>;
}

/** builtinParameters hand-builds stricter schemas for some tools, and those carried none of
 * the parameter descriptions the tool declares. Copy each declared description onto the
 * matching top-level field. The schema is built fresh per call, so this mutates no shared
 * node. */
function withDeclaredDescriptions<T>(schema: T, declared: unknown): T {
  const fields = (schema as { properties?: Record<string, Record<string, unknown>> }).properties;
  const source = (
    declared as { properties?: Record<string, { description?: unknown }> } | undefined
  )?.properties;
  if (!fields || !source) return schema;
  for (const [key, spec] of Object.entries(source)) {
    const field = fields[key];
    if (
      field &&
      field.description === undefined &&
      typeof spec?.description === "string" &&
      spec.description
    ) {
      field.description = spec.description;
    }
  }
  return schema;
}

/** A remote MCP server controls its own schemas, so a shape TypeBox cannot express must
 * degrade to a permissive object instead of failing every turn for the whole bot. */
function safeJsonSchemaParameters(tool: ConnectorTool) {
  try {
    return jsonSchemaParameters(tool.inputSchema);
  } catch (error) {
    getLogger().error(`unsupported input schema for tool ${tool.name}`, error);
    return Type.Object({});
  }
}

function builtinParameters(tool: ConnectorTool) {
  if (tool.name === "destination.write") {
    return Type.Object({
      collection: Type.String(),
      title: Type.String(),
      body: Type.String(),
    });
  }
  if (tool.name === "request_takeover") {
    return Type.Object({ reason: Type.String() });
  }
  if (tool.name === "ask_user") {
    return Type.Unsafe(tool.inputSchema) as unknown as ReturnType<typeof Type.Object>;
  }
  if (tool.name === "memory") {
    // The built-in schema carries every command's arguments and their descriptions.
    return Type.Unsafe(tool.inputSchema) as unknown as ReturnType<typeof Type.Object>;
  }
  if (tool.name === "shell") {
    return Type.Object({
      command: Type.String(),
      cwd: Type.Optional(Type.String()),
    });
  }
  if (tool.name === "spawn_bot") {
    return Type.Object({
      name: Type.String(),
      title: Type.Optional(Type.String()),
      instructions: Type.Optional(Type.String()),
      prompt: Type.Optional(Type.String()),
      computer_mode: Type.Optional(stringEnum(["team", "dedicated"], {})),
    });
  }
  if (tool.name === "update_bot") {
    return Type.Object({
      name: Type.Optional(Type.String()),
      title: Type.Optional(Type.String()),
      description: Type.Optional(Type.String()),
      color: Type.Optional(Type.String()),
      artifact_id: Type.Optional(Type.String()),
      use_attached_image: Type.Optional(Type.Boolean()),
      notifyOnFinish: Type.Optional(Type.Boolean()),
    });
  }
  if (tool.name === "create_space") {
    return Type.Object({ name: Type.String({ minLength: 1, maxLength: 60 }) });
  }
  if (tool.name === "archive_bot" || tool.name === "delete_bot") {
    return Type.Object({
      confirm_name: Type.String(),
      bot_id: Type.Optional(Type.String()),
    });
  }
  return undefined;
}

export function jsonSchemaParameters(
  schema: Record<string, unknown>,
  options: FieldOptions = {},
): ReturnType<typeof Type.Object> {
  // Preserve local references and intersections until parametersFor flattens root combinators.
  // Rebuilding properties loses recursive definitions, intersections and exact retained-payload constraints.
  if (
    schema.$defs ||
    Array.isArray(schema.allOf) ||
    "const" in schema ||
    Array.isArray(schema.enum)
  ) {
    return Type.Unsafe({ ...schema, ...options }) as unknown as ReturnType<typeof Type.Object>;
  }
  // Top-level oneOf/anyOf (e.g. request_secret's credential XOR connectionId)
  // must stay a union. Falling through to properties would drop the exclusivity
  // and re-expose both destinations as optional siblings.
  const alternatives = Array.isArray(schema.oneOf)
    ? schema.oneOf
    : Array.isArray(schema.anyOf)
      ? schema.anyOf
      : undefined;
  if (alternatives && alternatives.length > 0 && schema.properties == null) {
    return Type.Union(
      alternatives.map((variant) => jsonSchemaParameters(variant as Record<string, unknown>)),
      options,
    ) as unknown as ReturnType<typeof Type.Object>;
  }
  const properties = (schema.properties ?? {}) as Record<string, unknown>;
  const required = new Set(Array.isArray(schema.required) ? schema.required.map(String) : []);
  const fields: Record<string, ReturnType<typeof Type.Optional>> = {};
  for (const [key, spec] of Object.entries(properties)) {
    const field = jsonField(spec);
    fields[key] = (required.has(key) ? field : Type.Optional(field)) as unknown as ReturnType<
      typeof Type.Optional
    >;
  }
  // Preserve closed objects (e.g. request_secret destination oneOf branches).
  // Type.Object defaults to open, which would let connectionId+replace match both
  // anyOf variants after conversion.
  return schema.additionalProperties === false
    ? Type.Object(fields, { ...options, additionalProperties: false })
    : Type.Object(fields, options);
}

type FieldOptions = { description?: string };

/** Carry the parameter description when rebuilding its TypeBox node. */
function fieldOptions(definition: Record<string, unknown>): FieldOptions {
  return typeof definition.description === "string" && definition.description
    ? { description: definition.description }
    : {};
}

/** Use a plain string enum: some gateways discard the allowed values from anyOf/const unions. */
function stringEnum(values: readonly string[], options: FieldOptions) {
  return Type.Unsafe<string>({ type: "string", enum: [...values], ...options });
}

/** TypeBox only builds literals from primitives; anything else throws while the tool list is
 * being assembled, which would take down the whole turn. */
function enumUnion(values: readonly unknown[], options: FieldOptions = {}) {
  const members = values.map((value) =>
    value === null
      ? Type.Null()
      : typeof value === "string" || typeof value === "number" || typeof value === "boolean"
        ? Type.Literal(value)
        : undefined,
  );
  return members.every((member) => member !== undefined) ? Type.Union(members, options) : undefined;
}

export function jsonField(spec: unknown): ReturnType<typeof Type.String> {
  const definition = spec && typeof spec === "object" ? (spec as Record<string, unknown>) : {};
  const options = fieldOptions(definition);
  if (Array.isArray(definition.enum) && definition.enum.length > 0) {
    if (definition.enum.every((value) => typeof value === "string")) {
      return stringEnum(definition.enum as string[], options) as never;
    }
    const union = enumUnion(definition.enum, options);
    if (union) return union as never;
  }
  // A `const` names the only accepted value. Without this it degraded to a bare
  // string, so a discriminator like {type: {const: "bearer"}} told the model
  // nothing about which value to send -- and it guessed, twice.
  if ("const" in definition) {
    // Keep `const` (discriminators such as request_secret's auth.type depend on it) and
    // add the equivalent one-value `enum`, which survives converters that drop `const`.
    if (typeof definition.const === "string") {
      return Type.Unsafe<string>({
        type: "string",
        const: definition.const,
        enum: [definition.const],
        ...options,
      }) as never;
    }
    const literal = enumUnion([definition.const], options);
    if (literal) return literal as never;
  }
  // A discriminated union arrives as oneOf/anyOf with no sibling `type`. Without
  // this branch it fell through to the string default, so a model was told to
  // send an object-valued field as a bare string -- which is exactly what it did.
  const variants = Array.isArray(definition.oneOf)
    ? definition.oneOf
    : Array.isArray(definition.anyOf)
      ? definition.anyOf
      : undefined;
  if (variants && variants.length > 0) {
    // The alternatives can constrain an already typed value, for example required fields
    // on a Gmail email object. Its properties and the alternatives must reach the SDK together.
    if (definition.type !== undefined || definition.properties !== undefined)
      return Type.Unsafe({ ...definition }) as never;
    return Type.Union(
      variants.map((variant) => jsonField(variant)),
      options,
    ) as never;
  }
  if (Array.isArray(definition.type) && definition.type.length > 0) {
    // The description belongs on the union, not repeated on every member.
    const { description: _description, ...member } = definition;
    return Type.Union(
      definition.type.map((type) => jsonField({ ...member, type })),
      options,
    ) as never;
  }
  const type = "type" in definition ? String(definition.type) : "string";
  if (type === "null") return Type.Null(options) as never;
  if (type === "integer") return Type.Integer(definition) as never;
  if (type === "number") return Type.Number(definition) as never;
  if (type === "boolean") return Type.Boolean(options) as never;
  if (type === "array") {
    const arrayOptions: FieldOptions & {
      minItems?: number;
      maxItems?: number;
      uniqueItems?: boolean;
    } = { ...options };
    if (typeof definition.minItems === "number") arrayOptions.minItems = definition.minItems;
    if (typeof definition.maxItems === "number") arrayOptions.maxItems = definition.maxItems;
    if (definition.uniqueItems === true) arrayOptions.uniqueItems = true;
    return Type.Array(jsonField(definition.items), arrayOptions) as never;
  }
  if (type === "object") return jsonSchemaParameters(definition, options) as never;
  if (type === "string") {
    const bounds: { minLength?: number; maxLength?: number } = {};
    for (const key of ["minLength", "maxLength"] as const) {
      const value = definition[key];
      if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) bounds[key] = value;
    }
    return Type.String({ ...options, ...bounds });
  }
  return Type.String(options);
}
