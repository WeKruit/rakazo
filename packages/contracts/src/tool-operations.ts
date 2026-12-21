/** Resolve only same-document JSON pointers; never fetch external schemas. */
export function localSchemaReference(root: Record<string, unknown>, ref: string): unknown {
  if (ref === "#") return root;
  if (!ref.startsWith("#/")) return undefined;
  let pointer: string;
  try {
    pointer = decodeURIComponent(ref.slice(2));
  } catch {
    return undefined;
  }
  let value: unknown = root;
  for (const token of pointer.split("/")) {
    const key = token.replace(/~1/g, "/").replace(/~0/g, "~");
    if (!value || typeof value !== "object" || !Object.hasOwn(value, key)) return undefined;
    value = (value as Record<string, unknown>)[key];
  }
  return value;
}

type OperationField = {
  $ref?: string;
  const?: unknown;
  enum?: unknown[];
  type?: string;
  anyOf?: OperationField[];
  items?: OperationField;
  minItems?: number;
  maxItems?: number;
};

function resolved(field: OperationField, schema: Record<string, unknown>) {
  return field.$ref ? localSchemaReference(schema, field.$ref) as OperationField | undefined : field;
}

function discriminatorValues(field: OperationField, schema: Record<string, unknown>) {
  const value = resolved(field, schema);
  if (!value) return [];
  return (value.anyOf ?? [value]).flatMap(item => {
    const option = resolved(item, schema);
    return option?.enum ?? [option?.const];
  }).filter((name): name is string => typeof name === "string");
}

function fieldShape(field: OperationField, schema: Record<string, unknown>): string {
  const value = resolved(field, schema);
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
    const names = discriminatorValues(fields.operation, schema);
    const signature = Object.entries(fields)
      .filter(([key]) => key !== "operation")
      .map(([key, field]) => key + (variant.required?.includes(key) ? "" : "?") + fieldShape(field, schema))
      .join(", ");
    return names.map(name => ({ name, signature: name + "(" + signature + ")", variant }));
  });
}

/** Read the same discriminator before and after SDK normalization of a root union. */
export function toolOperations(schema: Record<string, unknown>): string[] {
  const field = (schema.properties as Record<string, OperationField> | undefined)?.operation;
  const names = field
    ? discriminatorValues(field, schema)
    : operationParameterVariants(schema).map(item => item.name);
  return [...new Set(names.filter(name => /^[a-zA-Z0-9_.-]+$/.test(name)))];
}
