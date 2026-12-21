import type { ConnectorCall, ConnectorTool } from "@rakazo/adapter-kit";
import { z } from "zod";
import { describeArgumentError } from "./connector-safety.js";
import { localSchemaReference } from "./openai-tool-parameters.js";

export const DIRECT_TOOL_LIMIT = 20;
export const TOOL_SEARCH_LIMIT = 10;
export const NAME_INDEX_MAX_NAMES = 200;
export const NAME_INDEX_MAX_BYTES = 2_048;
const MAX_QUERY_LENGTH = 200;
const MAX_GROUP_LENGTH = 200;
const MAX_TOOL_NAME_LENGTH = 200;
export const MAX_DESCRIPTION_LENGTH = 500;
/** The one search over every connector's deferred tools. */
export const TOOL_SEARCH = "connectors_search_tools";

type CatalogEntry = { tool: ConnectorTool; group: string };

export type CatalogSearchHit = {
  name: string;
  description: string;
  readOnly: boolean;
};

export type CatalogSearchResult =
  | { tools: CatalogSearchHit[] }
  | { index: Array<{ group: string; names: string[] }> }
  | { groups: Array<{ group: string; count: number }>; hint: string }
  | { group: string; names: string[]; error?: string }
  | { group: string; count: number; hint: string };

/**
 * A connector with more than DIRECT_TOOL_LIMIT tools lists the rest as deferred: their names are
 * found with connectors_search_tools and a found tool becomes one of the session's tools, called
 * by its own name (Claude Code's MCP tool search).
 */
export function deferTools(
  tools: ConnectorTool[],
  direct: ReadonlySet<ConnectorTool> = new Set(),
): ConnectorTool[] {
  if (tools.length <= DIRECT_TOOL_LIMIT) return tools;
  return tools.map((tool) => (direct.has(tool) ? tool : { ...tool, deferred: true }));
}

/**
 * The authorized tool a call's route names (its resource and operation), with the call's
 * arguments parsed by that tool's schema; undefined when the route names no resource.
 */
export function resolveRoutedCall(
  call: ConnectorCall,
  tools: readonly ConnectorTool[],
): { call: ConnectorCall; tool: ConnectorTool } | undefined {
  const route = call.route;
  if (!route?.resourceId) return undefined;
  const tool = tools.find(
    (candidate) =>
      candidate.route?.connectorId === route.connectorId &&
      candidate.route.resourceId === route.resourceId &&
      candidate.route.toolName === route.toolName,
  );
  if (!tool) throw new Error(`No tool ${route.toolName} on this connection.`);
  return {
    tool,
    call: {
      ...call,
      tool: tool.name,
      args: parseConnectorToolArgs(tool.inputSchema, call.args),
      route: tool.route,
    },
  };
}

export function catalogEntries(tools: ConnectorTool[]): CatalogEntry[] {
  return tools
    .map((tool) => ({ tool, group: catalogGroupOf(tool) }))
    .filter(({ tool }) => tool.name.length > 0 && tool.name.length <= MAX_TOOL_NAME_LENGTH);
}

export function catalogGroupLabel(
  name: string | null | undefined,
  kind: string,
  id: string,
): string {
  const trimmed = name?.trim();
  if (trimmed) return trimmed.slice(0, MAX_GROUP_LENGTH);
  const shortId = id.slice(0, 8) || "unknown";
  return `${kind}-${shortId}`.slice(0, MAX_GROUP_LENGTH);
}

export function searchCatalog(
  entries: CatalogEntry[],
  args: Record<string, unknown>,
): CatalogSearchResult {
  const query = String(args.query ?? "")
    .slice(0, MAX_QUERY_LENGTH)
    .trim()
    .toLowerCase();
  const groupFilter = String(args.group ?? "")
    .slice(0, MAX_GROUP_LENGTH)
    .trim();
  const scoped = groupFilter ? entries.filter((entry) => entry.group === groupFilter) : entries;

  if (!query) {
    if (groupFilter) {
      if (scoped.length === 0) {
        return {
          group: groupFilter,
          names: [],
          error: "Unknown or empty group",
        };
      }
      const group = scoped[0]!.group;
      const names = listNames(scoped);
      if (!fitsNameIndexBudget([{ group, names }])) {
        return {
          group,
          count: names.length,
          hint: "Pass query to search within this source.",
        };
      }
      return { group, names };
    }
    const grouped = groupedNames(scoped);
    if (!fitsNameIndexBudget(grouped)) {
      return {
        groups: grouped.map(({ group, names }) => ({ group, count: names.length })),
        hint: "Pass group to list names in one source.",
      };
    }
    return { index: grouped };
  }

  const requested = Number(args.limit ?? TOOL_SEARCH_LIMIT);
  const limit = Number.isFinite(requested)
    ? Math.max(1, Math.min(TOOL_SEARCH_LIMIT, Math.trunc(requested)))
    : TOOL_SEARCH_LIMIT;
  // The whole query first; only when nothing matches it, its words one by one.
  const score = scoped.some((entry) => termScore(entry, query) < 4) ? termScore : termsScore;
  const tools = scoped
    .map((entry) => ({ entry, score: score(entry, query) }))
    .filter(({ score }) => score < 4)
    .sort(
      (left, right) =>
        left.score - right.score || left.entry.tool.name.localeCompare(right.entry.tool.name),
    )
    .slice(0, limit)
    .map(({ entry }) => ({
      name: entry.tool.name,
      description: entry.tool.description.slice(0, MAX_DESCRIPTION_LENGTH),
      readOnly: entry.tool.readOnly === true,
    }));
  return { tools };
}

type OperationField = {
  $ref?: string;
  const?: unknown;
  enum?: unknown[];
  type?: string;
  items?: OperationField;
  minItems?: number;
  maxItems?: number;
};

function fieldShape(field: OperationField, schema: Record<string, unknown>): string {
  const value = field.$ref ? localSchemaReference(schema, field.$ref) as OperationField | undefined : field;
  if (!value) return "";
  if ("const" in value) return "=" + JSON.stringify(value.const);
  if (value.type === "array") {
    const range = value.minItems != null || value.maxItems != null
      ? `${value.minItems ?? 0}..${value.maxItems ?? ""}` : "";
    return `:${value.items?.type ?? ""}[${range}]`;
  }
  return typeof value.type === "string" ? ":" + value.type : "";
}

/** The SDK can flatten a root union into a single list of inputs. Preserve the
 * selected operation's field contract for its model-facing description and errors. */
export function operationParameterVariants(schema: Record<string, unknown>) {
  const variants = schema.oneOf ?? schema.anyOf;
  if (!Array.isArray(variants)) return [];
  return variants.flatMap((variant: {
    properties?: Record<string, OperationField>;
    required?: string[];
    additionalProperties?: boolean;
  } | null) => {
    const fields = variant?.properties;
    if (!variant || !fields?.operation) return [];
    const names = fields.operation.enum ?? [fields.operation.const];
    const signature = Object.entries(fields)
      .filter(([key]) => key !== "operation")
      .map(([key, field]) => key + (variant.required?.includes(key) ? "" : "?") + fieldShape(field, schema))
      .join(", ");
    return names.flatMap(name => typeof name === "string" ? [{ name, signature: name + "(" + signature + ")", variant }] : []);
  });
}

/** The union variants whose fixed (const) fields all equal the call's values. */
function keyedVariants(schema: Record<string, unknown>, args: Record<string, unknown>) {
  const variants = schema.oneOf ?? schema.anyOf;
  if (!Array.isArray(variants)) return [];
  return variants.filter((variant: { properties?: Record<string, { const?: unknown }> } | null) => {
    const fixed = Object.entries(variant?.properties ?? {}).filter(([, field]) => field && "const" in field);
    return fixed.length > 0 && fixed.every(([key, field]) => args[key] === field.const);
  }) as Record<string, unknown>[];
}

type Variant = { properties?: Record<string, { const?: unknown; enum?: unknown[] }> } | null;
const fixedValues = (variant: Record<string, unknown>) =>
  Object.fromEntries(
    Object.entries((variant as Variant)?.properties ?? {})
      .filter(([, field]) => field && "const" in field)
      .map(([key, field]) => [key, field.const]),
  );
/** Variants whose fixed keys the call either matches or leaves out, and whose operation fits it. */
function variantsAcceptingCall(schema: Record<string, unknown>, args: Record<string, unknown>) {
  const variants = schema.oneOf ?? schema.anyOf;
  if (!Array.isArray(variants)) return [];
  return variants.filter((variant: Variant) => {
    const properties = variant?.properties ?? {};
    const fixed = Object.entries(properties).filter(([, field]) => field && "const" in field);
    const operation = properties.operation;
    const operationFits =
      args.operation === undefined ||
      (operation !== undefined &&
        ("const" in operation ? operation.const === args.operation : operation.enum?.includes(args.operation) === true));
    return (
      fixed.length > 0 &&
      operationFits &&
      fixed.some(([key]) => !(key in args)) &&
      fixed.every(([key, field]) => !(key in args) || args[key] === field.const)
    );
  }) as Record<string, unknown>[];
}

// Zod summarizes failed union branches as "Invalid input". Return the declared field shape
// at that path so an agent can correct the call without guessing its nested argument names.
function toolArgumentDiagnostic(error: z.ZodError, schema: Record<string, unknown>, root: Record<string, unknown>) {
  const summary = describeArgumentError(error);
  const issue = error.issues.find(i => i.code === "invalid_union" && i.path.length);
  if (!issue) return summary;
  function resolve(value: unknown): Record<string, unknown> | undefined {
    if (!value || typeof value !== "object") return;
    const field = value as Record<string, unknown>;
    const node = typeof field.$ref === "string" ? localSchemaReference(root, field.$ref) : field;
    if (node && typeof node === "object") return node as Record<string, unknown>;
  }
  let node = resolve(schema);
  for (const key of issue.path) {
    if (!node) return summary;
    if (typeof key === "number") node = resolve(node.items);
    else if (typeof key === "string") node = resolve(resolve(node.properties)?.[key]);
    else return summary;
  }
  if (!node) return summary;
  return summary + "\nExpected JSON Schema at " + JSON.stringify(issue.path) + ": " + JSON.stringify(node);
}

export function parseConnectorToolArgs(
  inputSchema: Record<string, unknown>,
  args: Record<string, unknown>,
): Record<string, unknown> {
  // Zod's fromJSONSchema currently builds loose records for patternProperties and
  // skips additionalProperties: false, so reject that combination instead of
  // letting non-matching keys reach connector execution.
  if (inputSchema.patternProperties != null && inputSchema.additionalProperties === false) {
    throw new Error(
      "Tool schema is unsupported: patternProperties with additionalProperties false",
    );
  }
  const schema = z.fromJSONSchema(inputSchema as never);
  let parsed = schema.safeParse(args);
  // A key the schema does not know is dropped, never a refused call (user 12-19: no blocks on the
  // recruiter's request; stage 12-19: one stray key refused a save and the retry showed a second
  // card). Only when unknown keys are the call's sole problem.
  // A model-chosen identity (actor, space, user, thread, bot, run) is still refused: account
  // isolation is one of the four gates that stay (Development standard 12).
  if (
    !parsed.success &&
    parsed.error.issues.every(
      (issue) =>
        issue.code === "unrecognized_keys" && !issue.keys.some((key) => IDENTITY_KEYS.has(key)),
    )
  )
    parsed = schema.safeParse(withoutKeys(args, parsed.error.issues));
  if (!parsed.success) {
    // Diagnostics must not preempt the union-key inference below (e.g. an omitted target).
    const match = operationParameterVariants(inputSchema).filter(item =>
      item.name === args.operation && item.variant.additionalProperties === false &&
      Object.keys(fixedValues(item.variant)).every(key => key in args),
    );
    if (match.length === 1) {
      const { signature, variant } = match[0]!;
      const selected = z.fromJSONSchema({ ...variant, $defs: inputSchema.$defs } as never).safeParse(args);
      if (!selected.success)
        throw new Error(`Expected ${signature}. ${toolArgumentDiagnostic(selected.error, variant, inputSchema)}`);
    }
    // A union keyed by another field (a const such as target): the variant the call names says
    // which of its fields failed, where the union alone only reports "Invalid input".
    let keyed = keyedVariants(inputSchema, args);
    // A union key the call left out that only one variant can have (its operation names the
    // variant) is filled in, never a refused call (prod 12-19: "Drop those four" came back
    // "Invalid input" for a missing target:"candidate" and the recruiter's drop was never saved).
    if (!keyed.length) {
      const fitting = variantsAcceptingCall(inputSchema, args);
      if (fitting.length === 1) {
        const filled = { ...fixedValues(fitting[0]!), ...args };
        const retried = z.fromJSONSchema({ ...fitting[0], $defs: inputSchema.$defs } as never).safeParse(filled);
        if (retried.success) return retried.data as Record<string, unknown>;
        keyed = fitting;
      }
    }
    if (keyed.length === 1) {
      const selected = z.fromJSONSchema({ ...keyed[0], $defs: inputSchema.$defs } as never).safeParse(args);
      if (!selected.success)
        throw new Error(`Tool arguments are invalid: ${toolArgumentDiagnostic(selected.error, keyed[0]!, inputSchema)}`);
    }
    throw new Error(`Tool arguments are invalid: ${toolArgumentDiagnostic(parsed.error, inputSchema, inputSchema)}`);
  }
  return parsed.data as Record<string, unknown>;
}

const IDENTITY_KEYS = new Set(["actor", "spaceId", "userId", "threadId", "botId", "runId"]); // allowed-gate: security

/** The arguments without the keys each unrecognized-keys issue names at its path. */
function withoutKeys(args: Record<string, unknown>, issues: readonly z.core.$ZodIssue[]) {
  const copy = structuredClone(args) as Record<string, unknown>;
  for (const issue of issues) {
    if (issue.code !== "unrecognized_keys") continue;
    let node: unknown = copy;
    for (const key of issue.path) node = (node as Record<PropertyKey, unknown> | undefined)?.[key as PropertyKey];
    if (node && typeof node === "object") for (const key of issue.keys) delete (node as Record<string, unknown>)[key];
  }
  return copy;
}

export function assertConnectorToolArgs(
  inputSchema: Record<string, unknown>,
  args: Record<string, unknown>,
): void {
  parseConnectorToolArgs(inputSchema, args);
}

export function uniquifyInstalledToolName(installId: string, toolName: string): string {
  return `installed__${installId}__${toolName}`;
}

/** Prefix only when the same exposed name appears on more than one install. */
export function disambiguateInstalledToolNames(tools: ConnectorTool[]): ConnectorTool[] {
  const counts = new Map<string, number>();
  for (const tool of tools) counts.set(tool.name, (counts.get(tool.name) ?? 0) + 1);
  return tools.map((tool) => {
    const resourceId = tool.route?.resourceId;
    if (!resourceId || (counts.get(tool.name) ?? 0) < 2) return tool;
    return { ...tool, name: uniquifyInstalledToolName(resourceId, tool.name) };
  });
}

export function formatNameIndexText(groups: Array<{ group: string; names: string[] }>): string {
  return groups.map(({ group, names }) => `${group}:\n  ${names.join(", ")}`).join("\n");
}

export function fitsNameIndexBudget(groups: Array<{ group: string; names: string[] }>): boolean {
  const nameCount = groups.reduce((total, group) => total + group.names.length, 0);
  if (nameCount > NAME_INDEX_MAX_NAMES) return false;
  return Buffer.byteLength(formatNameIndexText(groups), "utf8") <= NAME_INDEX_MAX_BYTES;
}

function catalogGroupOf(tool: ConnectorTool): string {
  const labeled = tool.route?.catalogGroup?.trim();
  if (labeled) return labeled.slice(0, MAX_GROUP_LENGTH);
  return "other";
}

function catalogShortName(entry: CatalogEntry): string {
  const routeName = entry.tool.route?.toolName?.trim();
  if (routeName) return routeName;
  return entry.tool.name;
}

function groupedNames(entries: CatalogEntry[]): Array<{ group: string; names: string[] }> {
  const byGroup = new Map<string, string[]>();
  for (const entry of entries) {
    const names = byGroup.get(entry.group) ?? [];
    names.push(entry.tool.name);
    byGroup.set(entry.group, names);
  }
  return [...byGroup.entries()]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([group, names]) => ({
      group,
      names: [...new Set(names)].sort((left, right) => left.localeCompare(right)),
    }));
}

function listNames(entries: CatalogEntry[]): string[] {
  return [...new Set(entries.map((entry) => entry.tool.name))].sort((left, right) =>
    left.localeCompare(right),
  );
}

function termScore(entry: CatalogEntry, query: string): number {
  const name = entry.tool.name.toLowerCase();
  const shortName = catalogShortName(entry).toLowerCase();
  const description = entry.tool.description.toLowerCase();
  const group = entry.group.toLowerCase();
  if (name === query || shortName === query) return 0;
  if (name.startsWith(query) || shortName.startsWith(query)) return 1;
  if (name.includes(query) || shortName.includes(query) || group.includes(query)) return 2;
  if (description.includes(query)) return 3;
  return 4;
}

/**
 * Its words or tool names one by one (agents list several in one query), ranked by how many
 * match, then how well. 4 means no match.
 */
function termsScore(entry: CatalogEntry, query: string): number {
  const terms = [...new Set(query.split(/[\s,;|/]+/).filter((term) => term.length >= 3))];
  if (terms.length < 2) return 4;
  const scores = terms.map((term) => termScore(entry, term)).filter((score) => score < 4);
  if (!scores.length) return 4;
  // How many words match comes first: a tool that matches most of what was asked beats one whose
  // name holds a single common word ("email").
  return Math.min(3.9, (1 - scores.length / terms.length) * 3.5 + Math.min(...scores) * 0.1);
}

const ACTION_WORDS = new Set(
  "get list create update delete remove add send search read find fetch set make new save by for the a an of to from with tool tools api v1 v2 batch bulk all one many".split(
    " ",
  ),
);
/** The nouns of a tool's name ("create_draft" -> "draft"), singular. */
function nameNouns(name: string): string[] {
  const words = name
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((word) => word.length >= 3 && !ACTION_WORDS.has(word))
    .map((word) => (word.length > 4 && word.endsWith("s") ? word.slice(0, -1) : word));
  return [...new Set(words)];
}

/**
 * Other tools that do the same kind of work as one tool, best first: those whose name or
 * description mentions its nouns, a core tool before others. Deterministic; no model call.
 */
export function relatedTools(
  tools: readonly ConnectorTool[],
  toolName: string,
  isCore: (tool: ConnectorTool) => boolean = () => false,
  limit = 3,
): ConnectorTool[] {
  const nouns = nameNouns(toolName);
  if (!nouns.length) return [];
  return tools
    .map((tool) => {
      const name = tool.name.toLowerCase();
      const description = tool.description.toLowerCase();
      const score = nouns.reduce(
        (total, noun) => total + (name.includes(noun) ? 2 : description.includes(noun) ? 1 : 0),
        0,
      );
      return { tool, score };
    })
    .filter(({ score }) => score > 0)
    .sort(
      (left, right) =>
        right.score - left.score ||
        Number(isCore(right.tool)) - Number(isCore(left.tool)) ||
        left.tool.name.localeCompare(right.tool.name),
    )
    .slice(0, limit)
    .map(({ tool }) => tool);
}
