/** A call's operation, read from a catalog call's nested arguments too. */
export function toolOperation(args: Record<string, unknown>): string | undefined {
  const nested = args.arguments;
  const operation =
    args.operation ??
    (nested && typeof nested === "object"
      ? (nested as Record<string, unknown>).operation
      : undefined);
  return typeof operation === "string" ? operation : undefined;
}
