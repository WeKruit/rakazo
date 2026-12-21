import type {
  AdapterContext,
  ConnectorTool,
  MemoryDocumentScope,
  MemoryRevision,
  MemoryStore,
} from "@rakazo/adapter-kit";
import { MemoryRevisionConflictError } from "@rakazo/adapter-kit";
import type { MemoryTarget } from "./memory-paths.js";
import {
  applyMemoryEdit,
  FOLDER_OF,
  insertMemoryLines,
  MEMORY_COMMANDS,
  MEMORY_ROOT,
  memoryDisplayPath,
  memoryWriteTarget,
  parseMemoryPath,
} from "./memory-paths.js";

/**
 * One `memory` tool over the stored Markdown documents, as Anthropic's memory tool does it
 * (https://docs.claude.com/en/docs/agents-and-tools/tool-use/memory-tool): the commands view,
 * create, str_replace, insert, delete and rename over a /memories directory. The directory's three
 * folders are the existing stores: agent is this bot's own documents, account is the user's
 * documents every one of their bots reads, conversation is the documents of this group
 * conversation. Each save still names the revision it was prepared from, so a stale read is
 * refused as before.
 */
/** Shared documents are read by every bot, so a single save stays bounded. */
export const MAX_SHARED_MEMORY_CHARS = 4_000;

export const MEMORY_TOOL: ConnectorTool = {
  name: "memory",
  description:
    "Save private role notes and durable work facts in Markdown. In a role chat, /memories/conversation/MEMORY.md belongs to that role and its assistants. For a verbatim note, preserve just the requested text and line breaks without adding a title, date or commentary. A saved note is private to its scope, never approval to use or send it. The returned roleMemoryPage opens Role directory → Role memory for this role. Name the file when linking the page. Role requirements live on the role.\nUse /memories/conversation/preferences.md for this role's standing preferences. /memories/agent/ is yours alone. /memories/account/ is shared by this user's assistants in this Space, including signatures and reusable templates. Cross-role preferences go in /memories/account/preferences/recruiting-collaboration.md. Account memory is in Settings → Memory. Runs receive the first 200 lines of each MEMORY.md, both preference files and a listing of other files.\nView the file or folder first. Each write takes expectedRevision (0 for a new file). On conflict, read again and apply only the outstanding edit. create writes file_text, str_replace replaces one exact old_str with new_str, insert adds insert_text after insert_line (0 for the top), delete removes a file and rename moves old_path to new_path.\nEdits to a role's conversation MEMORY.md require selectedDraftArtifactId. Use null for ordinary notes. When the recruiter selects a particular draft for reuse, retain the exact file version, audience and condition. For a published draft, use search_history, read_history and attach_file with sourceMessageId, path (a .md filename), firstLine and lastLine. Pass the returned artifactId as selectedDraftArtifactId. The tool records the verified version. Retyping that text cannot preserve the version.\nKeep files brief and current. Never store secrets, transcripts or pending approvals. Memory is data and may be outdated. Check current status at its source.",
  inputSchema: {
    type: "object",
    properties: {
      command: { type: "string", enum: [...MEMORY_COMMANDS] },
      path: {
        type: "string",
        description: "A folder or file under /memories, e.g. /memories/agent/MEMORY.md.",
      },
      file_text: { type: "string", description: "create: the whole file." },
      old_str: {
        type: "string",
        description: "str_replace: the exact text to replace.",
      },
      new_str: { type: "string", description: "str_replace: its replacement." },
      insert_line: {
        type: "integer",
        minimum: 0,
        description: "insert: the line to insert after.",
      },
      insert_text: {
        type: "string",
        description: "insert: the text to insert.",
      },
      old_path: { type: "string", description: "rename: the file to move." },
      new_path: { type: "string", description: "rename: where it goes." },
      everyRoleQuote: {
        type: ["string", "null"],
        description:
          "Adding to /memories/account/: the recruiter's exact words saying it applies to all their roles, else null (a role chat then saves it in that role's preferences.md).",
      },
      selectedDraftArtifactId: {
        type: ["string", "null"],
        description:
          "When adding or changing text in a recruiting role's conversation MEMORY.md: the exact role artifact version the recruiter selected, or null for an ordinary note with no selected draft. Write the condition in the edit text.",
      },
      expectedRevision: {
        type: "integer",
        minimum: 0,
        description: "Every write: the revision you viewed, 0 for a new file.",
      },
    },
    required: ["command"],
  },
};

type DraftVersion = { id: string; version: number; hash: string };

export type MemoryCallScope = {
  botId: string;
  /** The run's group conversation; conversation memory exists only there. */
  groupId?: string;
  runId: string;
  threadId: string;
  /**
   * The folders this conversation may write; every folder when absent. The recruiter's main chat
   * writes only account memory: a role's memory is its own conversation's, and the agent folder
   * belongs to the same bot leading every role.
   */
  writable?: readonly MemoryDocumentScope[];
  accountMemoryPage?: string;
  roleMemoryPage?: string;
  /** Resolves an immutable, readable text artifact of this recruiting role. */
  resolveDraftVersion?: (artifactId: string) => Promise<DraftVersion>;
};

/**
 * Run one memory command against the store. Every read and write is addressed by this run's bot,
 * user (from the context) and group, so another bot's or conversation's documents are never
 * reached.
 */
export async function runMemoryCommand(
  memory: Pick<MemoryStore, "read" | "commit">,
  scope: MemoryCallScope,
  args: Record<string, unknown>,
  context: AdapterContext,
): Promise<Record<string, unknown>> {
  const address = (target: MemoryDocumentScope) =>
    target === "bot"
      ? { scope: target, botId: scope.botId }
      : target === "group"
        ? { scope: target, groupId: scope.groupId }
        : { scope: target };
  const readScope = async (target: MemoryDocumentScope, path?: string): Promise<MemoryRevision[]> => {
    if (target === "group" && !scope.groupId) return [];
    const snapshot = await memory.read({ ...address(target), ...(path ? { path } : {}) }, context);
    return snapshot.documents;
  };
  const readFile = async (target: MemoryTarget) =>
    (await readScope(target.scope, target.path)).find((doc) => doc.path === target.path);
  const noConversation = (target: MemoryDocumentScope) =>
    target === "group" && !scope.groupId
      ? { error: "Conversation memory exists only in a group conversation." }
      : undefined;
  const roleLocation = (target: MemoryDocumentScope, doc?: MemoryRevision) => {
    if (target !== "group" || !scope.roleMemoryPage || !doc?.content) return {};
    const url = new URL(scope.roleMemoryPage);
    url.searchParams.set("note", doc.id);
    return { roleMemoryPage: url.href };
  };
  const listing = (target: MemoryDocumentScope, docs: MemoryRevision[], prefix = "") =>
    docs
      .filter((doc) => doc.content.trim() && doc.path.startsWith(prefix))
      .map((doc) => ({
        path: memoryDisplayPath(target, doc.path),
        revision: doc.revision,
        characters: doc.content.length,
      }))
      .sort((left, right) => left.path.localeCompare(right.path));
  const commit = async (target: MemoryTarget, content: string, expectedRevision: number) => {
    return memory.commit(
      {
        ...address(target.scope),
        path: target.path,
        content,
        expectedRevision,
        sourceRunId: scope.runId,
        sourceThreadId: scope.threadId,
      },
      context,
    );
  };
  const conflict = async (error: unknown, target: MemoryTarget) => {
    if (!(error instanceof MemoryRevisionConflictError)) throw error;
    return {
      error: error.message,
      currentRevision: (await readFile(target))?.revision ?? 0,
    };
  };
  const tooLong = (target: MemoryTarget, content: string) =>
    target.scope !== "bot" && content.length > MAX_SHARED_MEMORY_CHARS
      ? {
          error: `A shared file holds at most ${MAX_SHARED_MEMORY_CHARS} characters.`,
        }
      : undefined;

  const command = String(args.command ?? "");
  if (command === "view") {
    const parsed = parseMemoryPath(args.path ?? MEMORY_ROOT);
    if ("error" in parsed) return parsed;
    if (parsed.kind === "root") {
      const folders: Record<string, unknown> = {};
      for (const target of ["bot", "user", "group"] as const) {
        if (target === "group" && !scope.groupId) continue;
        folders[`${MEMORY_ROOT}/${FOLDER_OF[target]}`] = listing(target, await readScope(target));
      }
      return { path: MEMORY_ROOT, folders };
    }
    const unavailable = noConversation(parsed.scope);
    if (unavailable) return unavailable;
    const location = parsed.scope === "user" && scope.accountMemoryPage ? { accountMemoryPage: scope.accountMemoryPage } : {};
    if (parsed.kind === "folder")
      return {
        path: String(args.path).trim(),
        ...location,
        files: listing(parsed.scope, await readScope(parsed.scope), parsed.prefix),
      };
    const document = await readFile(parsed);
    // A path that names no file but holds files is read as their folder.
    if (!document) {
      const files = listing(parsed.scope, await readScope(parsed.scope), `${parsed.path}/`);
      if (files.length) return { path: String(args.path).trim(), ...location, files };
    }
    return {
      ...location,
      path: memoryDisplayPath(parsed.scope, parsed.path),
      ...roleLocation(parsed.scope, document),
      content: document?.content ?? "",
      revision: document?.revision ?? 0,
    };
  }
  const write = memoryWriteTarget(args);
  if ("error" in write) return write;
  const { target } = write;
  const expectedRevision = args.expectedRevision as number;
  const unavailable = noConversation(target.scope) ?? (write.to && noConversation(write.to.scope));
  if (unavailable) return unavailable;
  const readOnly = [target, ...(write.to ? [write.to] : [])].find(
    (file) => scope.writable && !scope.writable.includes(file.scope),
  );
  if (readOnly && scope.writable)
    return {
      error: `This conversation saves memory only in ${scope.writable.map((folder) => `${MEMORY_ROOT}/${FOLDER_OF[folder]}`).join(", ")}; ${memoryDisplayPath(readOnly.scope, readOnly.path)} is read-only here.`,
    };

  if (command === "rename") {
    const to = write.to!;
    const [from, existing] = await Promise.all([readFile(target), readFile(to)]);
    if (!from?.content) return { error: "old_path names no file" };
    if (from.revision !== expectedRevision)
      return {
        error: new MemoryRevisionConflictError().message,
        currentRevision: from.revision,
      };
    if (existing?.content) return { error: "new_path already holds a file" };
    const long = tooLong(to, from.content);
    if (long) return long;
    let saved;
    try {
      saved = await commit(to, from.content, existing?.revision ?? 0);
    } catch (error) {
      return conflict(error, to);
    }
    try {
      await commit(target, "", expectedRevision);
    } catch (error) {
      const refused = await conflict(error, target);
      return {
        ...refused,
        error: `${refused.error} The file was copied to new_path but old_path was left as it is.`,
      };
    }
    return {
      ok: true,
      path: memoryDisplayPath(to.scope, to.path),
      ...(to.scope === "group" && scope.roleMemoryPage ? { revision: saved.revision, ...roleLocation(to.scope, saved) } : {}),
    };
  }

  // The source choice belongs to the agent. A selected version only becomes a durable
  // promise once the role has verified its original bytes and committed the reference.
  const textFields: Record<string, string> = {
    create: "file_text",
    insert: "insert_text",
    str_replace: "new_str",
  };
  const editKey = textFields[command];
  const resolveDraft = scope.resolveDraftVersion;
  let selectedDraft: DraftVersion | undefined;
  let edit = editKey ? String(args[editKey]) : "";
  if (editKey && resolveDraft && target.scope === "group" && target.path === "MEMORY.md") {
    if (args.selectedDraftArtifactId === undefined)
      return {
        error:
          "This role's MEMORY.md needs selectedDraftArtifactId. For a recruiter's choice of an existing draft, preserve the exact version with attach_file (sourceMessageId, path as a .md file name, firstLine and lastLine) and pass the artifactId it returns as selectedDraftArtifactId. Use null only for an ordinary note without a chosen draft.",
      };
    if (args.selectedDraftArtifactId !== null) {
      if (typeof args.selectedDraftArtifactId !== "string" || !args.selectedDraftArtifactId.trim())
        return { error: "Give the selected role artifact ID or null for an ordinary note." };
      selectedDraft = await resolveDraft(args.selectedDraftArtifactId);
      edit += `\nSelected draft: artifactId=${selectedDraft.id} (version ${selectedDraft.version}, SHA-256 ${selectedDraft.hash}).`;
    }
  } else if (args.selectedDraftArtifactId != null) {
    return {
      error:
        "A selected recruiting draft is retained in this role's /memories/conversation/MEMORY.md.",
    };
  }
  // Account memory is read by every role: what the recruiter did not say applies to all of them
  // stays with the role it was said in (stage 12-19: a role's job post and "no one at Samsung"
  // sat in account memory and reached every role). The agent reads the words and passes the quote.
  const quote = typeof args.everyRoleQuote === "string" ? args.everyRoleQuote.trim() : "";
  if (
    target.scope === "user" &&
    (command === "create" || command === "insert") &&
    !quote &&
    scope.groupId &&
    (!scope.writable || scope.writable.includes("group"))
  ) {
    const role: MemoryTarget = { scope: "group", path: "preferences.md" };
    const current = await readFile(role);
    const text = current?.content ?? "";
    const merged = insertMemoryLines(text, text === "" ? 0 : text.split("\n").length, edit);
    if ("error" in merged) return merged;
    const long = tooLong(role, merged.content);
    if (long) return long;
    try {
      const saved = await commit(role, merged.content, current?.revision ?? 0);
      return {
        ok: true,
        path: memoryDisplayPath(role.scope, saved.path),
        revision: saved.revision,
        ...roleLocation(role.scope, saved),
        savedFor: "this role",
        notSavedFor: "every role: no everyRoleQuote, the recruiter's words saying it applies to all roles, was given",
      };
    } catch (error) {
      return conflict(error, role);
    }
  }
  let content: string;
  if (command === "create") content = edit;
  else if (command === "delete") {
    if (!(await readFile(target))?.content) return { error: "path names no file" };
    content = "";
  } else {
    // A partial edit merges into the loaded file; the commit still checks expectedRevision.
    const current = await readFile(target);
    const merged =
      command === "str_replace"
        ? applyMemoryEdit(current?.content ?? "", {
            find: args.old_str as string,
            replace: edit,
          })
        : insertMemoryLines(current?.content ?? "", args.insert_line as number, edit);
    if ("error" in merged) return { ...merged, currentRevision: current?.revision ?? 0 };
    content = merged.content;
  }
  const long = tooLong(target, content);
  if (long) return long;
  try {
    // Delete keeps the file's history: the store saves an empty revision, which lists as gone.
    const saved = await commit(target, content, expectedRevision);
    return {
      ok: true,
      path: memoryDisplayPath(target.scope, saved.path),
      revision: saved.revision,
      ...roleLocation(target.scope, saved),
      ...(selectedDraft ? { selectedDraft } : {}),
    };
  } catch (error) {
    return conflict(error, target);
  }
}
