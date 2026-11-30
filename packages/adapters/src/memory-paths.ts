import type { MemoryDocumentScope } from "@rakazo/adapter-kit";

/**
 * The /memories paths and the arguments of the memory tool's commands, in the shape of
 * Anthropic's memory tool (https://docs.claude.com/en/docs/agents-and-tools/tool-use/memory-tool).
 * Pure: nothing here reads or writes the store.
 */
export const MEMORY_ROOT = "/memories";
const FOLDERS = {
  agent: "bot",
  account: "user",
  conversation: "group",
} as const;
type Folder = keyof typeof FOLDERS;
export const FOLDER_OF: Record<MemoryDocumentScope, Folder> = {
  bot: "agent",
  user: "account",
  group: "conversation",
};

export const MEMORY_COMMANDS = [
  "view",
  "create",
  "str_replace",
  "insert",
  "delete",
  "rename",
] as const;
type MemoryCommand = (typeof MEMORY_COMMANDS)[number];

export type MemoryTarget = { scope: MemoryDocumentScope; path: string };
type ParsedPath =
  | { kind: "root" }
  | { kind: "folder"; scope: MemoryDocumentScope; prefix: string }
  | { kind: "file"; scope: MemoryDocumentScope; path: string };

/** A /memories path, or the reason it is not one. Paths never climb out of their folder. */
export function parseMemoryPath(raw: unknown): ParsedPath | { error: string } {
  if (typeof raw !== "string" || !raw.trim()) return { error: "path is required" };
  const parts = raw.trim().split("/").filter(Boolean);
  if (parts[0] !== MEMORY_ROOT.slice(1))
    return {
      error: `path must start with ${MEMORY_ROOT}/agent, /account or /conversation`,
    };
  if (parts.some((part) => part === "." || part === ".."))
    return { error: "path must not contain . or .." };
  if (parts.length === 1) return { kind: "root" };
  const folder = parts[1] as Folder;
  if (!Object.hasOwn(FOLDERS, folder))
    return {
      error: `${MEMORY_ROOT} holds only agent, account and conversation`,
    };
  const scope = FOLDERS[folder];
  const rest = parts.slice(2).join("/");
  if (!rest) return { kind: "folder", scope, prefix: "" };
  return raw.trim().endsWith("/")
    ? { kind: "folder", scope, prefix: `${rest}/` }
    : { kind: "file", scope, path: rest };
}

/** The /memories path the model reads for a stored document. */
export function memoryDisplayPath(scope: MemoryDocumentScope, path: string): string {
  return `${MEMORY_ROOT}/${FOLDER_OF[scope]}/${path}`;
}

const isRevision = (value: unknown) => Number.isSafeInteger(value) && (value as number) >= 0;

/** The file a write changes and what is wrong with its arguments, checked before any read. */
export function memoryWriteTarget(
  args: Record<string, unknown>,
): { target: MemoryTarget; to?: MemoryTarget } | { error: string } {
  const command = String(args.command ?? "") as MemoryCommand;
  if (!MEMORY_COMMANDS.includes(command))
    return { error: `command must be one of ${MEMORY_COMMANDS.join(", ")}` };
  if (command === "view") return { error: "view does not write" };
  if (!isRevision(args.expectedRevision))
    return {
      error: "expectedRevision must be a nonnegative integer; view the file first",
    };
  const file = (raw: unknown): MemoryTarget | { error: string } => {
    const parsed = parseMemoryPath(raw);
    if ("error" in parsed) return parsed;
    if (parsed.kind !== "file") return { error: "name a file, not a folder" };
    return { scope: parsed.scope, path: parsed.path };
  };
  if (command === "rename") {
    const from = file(args.old_path);
    if ("error" in from) return from;
    const to = file(args.new_path);
    if ("error" in to) return to;
    if (from.scope === to.scope && from.path === to.path)
      return { error: "new_path must differ from old_path" };
    return { target: from, to };
  }
  const target = file(args.path);
  if ("error" in target) return target;
  if (command === "create" && typeof args.file_text !== "string")
    return { error: "file_text must be a string" };
  if (command === "str_replace") {
    if (typeof args.old_str !== "string" || !args.old_str)
      return { error: "old_str must be a non-empty string" };
    if (typeof args.new_str !== "string") return { error: "new_str must be a string" };
  }
  if (command === "insert") {
    if (!isRevision(args.insert_line))
      return { error: "insert_line must be a nonnegative integer" };
    if (typeof args.insert_text !== "string") return { error: "insert_text must be a string" };
  }
  return { target };
}

/**
 * Merge a partial edit into the loaded document. The caller commits the result with the
 * revision it read, so a stale read is still rejected by the store. Errors never echo
 * document text.
 */
export function applyMemoryEdit(
  content: string,
  edit: { find: string; replace: string },
): { content: string } | { error: string } {
  const first = content.indexOf(edit.find);
  if (first < 0)
    return {
      error: "old_str was not found in the current file. View it and use its exact text.",
    };
  if (content.indexOf(edit.find, first + edit.find.length) >= 0)
    return {
      error:
        "old_str matches more than one place. Include more surrounding text so it matches exactly once.",
    };
  return {
    content: content.slice(0, first) + edit.replace + content.slice(first + edit.find.length),
  };
}

/** insert_text after line `line` (0 is the top); a line past the end is refused. */
export function insertMemoryLines(
  content: string,
  line: number,
  text: string,
): { content: string } | { error: string } {
  const lines = content === "" ? [] : content.split("\n");
  if (line > lines.length)
    return {
      error: `insert_line ${line} is past the end; the file has ${lines.length} lines`,
    };
  lines.splice(line, 0, ...text.split("\n"));
  return { content: lines.join("\n") };
}
