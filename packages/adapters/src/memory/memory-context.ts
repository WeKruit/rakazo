import { createHash } from "node:crypto";
import type {
  AdapterContext,
  MemoryDocumentScope,
  MemorySnapshot,
  MemoryStore,
} from "@rakazo/adapter-kit";
import { ACCOUNT_PREFERENCES_FILE, ROLE_PREFERENCES_FILE } from "@rakazo/domain/approvals";
import { memoryDisplayPath } from "./memory-paths.js";

/**
 * The memory a run starts with, in Claude Code's auto-memory shape
 * (code.claude.com/docs/en/memory): each folder's MEMORY.md is the index loaded at the start of
 * every run, its first 200 lines or 25 KB, and the account preferences file is loaded like a
 * user CLAUDE.md. Every other file is listed by path and read on demand with the memory tool.
 * The text states facts only; how to use memory is in the memory tool's description.
 */
export const MEMORY_INDEX_FILE = "MEMORY.md";
export { ACCOUNT_PREFERENCES_FILE };

const MAX_LOADED_BYTES = 25 * 1024;
const MAX_LOADED_LINES = 200;
const MAX_LISTED_FILES = 100;

type ScopedMemoryDocument = MemorySnapshot["documents"][number] & {
  scope: MemoryDocumentScope;
};

export type LoadedMemoryDocument = {
  id: string;
  scope: MemoryDocumentScope;
  path: string;
  revision: number;
  /** Hash of the stored version before redaction or truncation. */
  sha256: string;
  includedContent: string;
  /** listed: named in the index, read on demand; budget: a loaded file that did not fit. */
  disposition: "included" | "truncated" | "listed" | "empty" | "budget";
};

export type LoadedAgentMemoryContext = {
  text?: string;
  documents: LoadedMemoryDocument[];
};

/** Files loaded in full, in this order: account first, then this conversation, then the bot. */
const LOADED: Array<[MemoryDocumentScope, string]> = [
  ["user", ACCOUNT_PREFERENCES_FILE],
  ["user", MEMORY_INDEX_FILE],
  ["group", MEMORY_INDEX_FILE],
  ["group", ROLE_PREFERENCES_FILE],
  ["bot", MEMORY_INDEX_FILE],
];
const SCOPE_ORDER: MemoryDocumentScope[] = ["user", "group", "bot"];

export async function loadAgentMemoryContext(
  memory: Pick<MemoryStore, "read">,
  botId: string,
  context: AdapterContext,
  maxBytes = MAX_LOADED_BYTES,
  redact: (value: string) => string = (value) => value,
  /** The run's group conversation (a role's chat), whose memory every member reads. */
  groupId?: string | null,
): Promise<LoadedAgentMemoryContext> {
  const [botMemory, userMemory, groupMemory] = await Promise.all([
    memory.read({ scope: "bot", botId }, context),
    memory.read({ scope: "user" }, context),
    groupId ? memory.read({ scope: "group", groupId }, context) : { documents: [] },
  ]);
  const documents: ScopedMemoryDocument[] = [
    ...userMemory.documents.map((document) => ({ ...document, scope: "user" as const })),
    ...groupMemory.documents.map((document) => ({ ...document, scope: "group" as const })),
    ...botMemory.documents.map((document) => ({ ...document, scope: "bot" as const })),
  ];
  const loadedRank = (document: ScopedMemoryDocument) =>
    LOADED.findIndex(([scope, path]) => scope === document.scope && path === document.path);

  const entries = documents.map((document) => {
    const path = redact(document.path);
    const content = redact(document.content);
    const entry: LoadedMemoryDocument = {
      id: document.id,
      scope: document.scope,
      path,
      revision: document.revision,
      sha256: createHash("sha256").update(document.content, "utf8").digest("hex"),
      includedContent: "",
      // A deleted file is an empty revision; it is neither loaded nor listed.
      disposition: document.content.trim() && content.trim() ? "listed" : "empty",
    };
    return { document, entry, content, rank: loadedRank(document) };
  });

  const open = "<memory>\nMemory files at the start of this run.";
  const close = "\n</memory>";
  let remaining = maxBytes - byteLength(open) - byteLength(close);
  const sections: string[] = [];
  const cut: string[] = [];
  for (const item of entries
    .filter((item) => item.rank >= 0 && item.entry.disposition === "listed")
    .sort((left, right) => left.rank - right.rank)) {
    const { entry, content, document } = item;
    const heading = `\n\n## ${memoryDisplayPath(entry.scope, entry.path)} (${describe(document, content)})\n`;
    const lines = content.split("\n");
    const firstLines = lines.slice(0, MAX_LOADED_LINES).join("\n");
    const included = truncateUtf8(firstLines, remaining - byteLength(heading));
    if (!included.trim()) {
      entry.disposition = "budget";
      cut.push(memoryDisplayPath(entry.scope, entry.path));
      continue;
    }
    entry.includedContent = included;
    entry.disposition = included === content ? "included" : "truncated";
    if (entry.disposition === "truncated") cut.push(memoryDisplayPath(entry.scope, entry.path));
    sections.push(heading, included);
    remaining -= byteLength(heading) + byteLength(included);
  }

  const listed = entries
    .filter((item) => item.entry.disposition === "listed")
    .sort(
      (left, right) =>
        SCOPE_ORDER.indexOf(left.entry.scope) - SCOPE_ORDER.indexOf(right.entry.scope) ||
        left.entry.path.localeCompare(right.entry.path),
    );
  const tail: string[] = [];
  if (cut.length) tail.push(`\n\nShown in part (first lines only): ${cut.join(", ")}.`);
  if (listed.length) {
    const lines = listed
      .slice(0, MAX_LISTED_FILES)
      .map(
        ({ entry, document, content }) =>
          `\n- ${memoryDisplayPath(entry.scope, entry.path)} (${describe(document, content)})`,
      );
    const more =
      listed.length > MAX_LISTED_FILES
        ? `\n- and ${listed.length - MAX_LISTED_FILES} more files`
        : "";
    tail.push(`\n\nOther files, not shown:${lines.join("")}${more}`);
  }
  // The list of files is never cut: a file the run cannot see is at least named.
  if (!sections.length && !tail.length) return { documents: entries.map((item) => item.entry) };
  return {
    text: `${open}${sections.join("")}${tail.join("")}${close}`,
    documents: entries.map((item) => item.entry),
  };
}

function describe(document: { revision: number; updatedAt?: string }, content: string): string {
  const timestamp = Date.parse(document.updatedAt ?? "");
  const updated = Number.isFinite(timestamp)
    ? `, updated ${new Date(timestamp).toISOString().slice(0, 10)}`
    : "";
  return `revision ${document.revision}${updated}, ${content.split("\n").length} lines`;
}

function byteLength(value: string): number {
  return Buffer.byteLength(value, "utf8");
}

function truncateUtf8(value: string, maxBytes: number): string {
  if (maxBytes <= 0) return "";
  if (byteLength(value) <= maxBytes) return value;
  const characters: string[] = [];
  let bytes = 0;
  for (const character of value) {
    const characterBytes = byteLength(character);
    if (bytes + characterBytes > maxBytes) break;
    characters.push(character);
    bytes += characterBytes;
  }
  return characters.join("");
}
