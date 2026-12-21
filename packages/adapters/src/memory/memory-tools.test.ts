import type { AdapterContext, MemoryCommitRequest, MemoryReadRequest } from "@rakazo/adapter-kit";
import { MemoryRevisionConflictError } from "@rakazo/adapter-kit";
import { describe, expect, it, vi } from "vitest";
import {
  applyMemoryEdit,
  insertMemoryLines,
  memoryWriteTarget,
  parseMemoryPath,
} from "./memory-paths.js";
import { MEMORY_TOOL, runMemoryCommand } from "./memory-tools.js";

const context = {
  spaceId: "space",
  userId: "user",
  botId: "bot",
  runId: "run",
} as AdapterContext;
const scope = { botId: "bot", groupId: "group", runId: "run", threadId: "thread" };

const roleMemoryPage = "https://example.test/app?view=roles&detail=role";

type Stored = {
  scope: string;
  botId?: string;
  groupId?: string;
  path: string;
  content: string;
  revision: number;
};

/** An in-memory store with the real store's revision check, addressed like the real one. */
function store(documents: Stored[] = []) {
  const docs = [...documents];
  const owner = (request: MemoryReadRequest | MemoryCommitRequest, doc: Stored) =>
    doc.scope === request.scope &&
    (request.scope !== "bot" || doc.botId === request.botId) &&
    (request.scope !== "group" || doc.groupId === request.groupId);
  const read = vi.fn(async (request: MemoryReadRequest) => ({
    documents: docs
      .filter((doc) => owner(request, doc) && (!request.path || doc.path === request.path))
      .map((doc) => ({ id: `doc-${docs.indexOf(doc)}`, ...doc })),
  }));
  const commit = vi.fn(async (request: MemoryCommitRequest) => {
    const existing = docs.find((doc) => owner(request, doc) && doc.path === request.path);
    if ((existing?.revision ?? 0) !== request.expectedRevision)
      throw new MemoryRevisionConflictError();
    if (existing) {
      existing.content = request.content;
      existing.revision += 1;
      return {
        id: `doc-${docs.indexOf(existing)}`,
        path: existing.path,
        revision: existing.revision,
        content: request.content,
      };
    }
    docs.push({
      scope: request.scope,
      ...(request.botId ? { botId: request.botId } : {}),
      ...(request.groupId ? { groupId: request.groupId } : {}),
      path: request.path,
      content: request.content,
      revision: 1,
    });
    return { id: `doc-${docs.length - 1}`, path: request.path, revision: 1, content: request.content };
  });
  return { docs, memory: { read, commit }, read, commit };
}

describe("memory paths", () => {
  it("maps the three folders onto the agent, account and conversation stores", () => {
    expect(parseMemoryPath("/memories")).toEqual({ kind: "root" });
    expect(parseMemoryPath("/memories/agent/MEMORY.md")).toEqual({
      kind: "file",
      scope: "bot",
      path: "MEMORY.md",
    });
    expect(parseMemoryPath("/memories/account/preferences/recruiting-collaboration.md")).toEqual({
      kind: "file",
      scope: "user",
      path: "preferences/recruiting-collaboration.md",
    });
    expect(parseMemoryPath("/memories/conversation/")).toEqual({
      kind: "folder",
      scope: "group",
      prefix: "",
    });
  });

  it("refuses paths outside /memories or climbing out of a folder", () => {
    expect(parseMemoryPath("MEMORY.md")).toHaveProperty("error");
    expect(parseMemoryPath("/memories/other/x.md")).toHaveProperty("error");
    expect(parseMemoryPath("/memories/agent/../account/x.md")).toHaveProperty("error");
  });

  it("checks a write's arguments before any read", () => {
    expect(
      memoryWriteTarget({ command: "create", path: "/memories/agent/a.md", file_text: "x" }),
    ).toEqual({
      error: expect.stringContaining("expectedRevision"),
    });
    expect(
      memoryWriteTarget({
        command: "create",
        path: "/memories/agent",
        file_text: "x",
        expectedRevision: 0,
      }),
    ).toEqual({
      error: "name a file, not a folder",
    });
    expect(
      memoryWriteTarget({
        command: "str_replace",
        path: "/memories/agent/a.md",
        old_str: "",
        new_str: "b",
        expectedRevision: 1,
      }),
    ).toEqual({ error: "old_str must be a non-empty string" });
  });
});

describe("runMemoryCommand", () => {
  it("saves each folder to its own store, addressed by this run's bot and group", async () => {
    expect(MEMORY_TOOL.description).toContain("Role directory");
    expect(MEMORY_TOOL.description).toContain("Role memory");
    const s = store();
    for (const path of [
      "/memories/agent/MEMORY.md",
      "/memories/account/prefs.md",
      "/memories/conversation/NOTES.md",
    ])
      expect(
        await runMemoryCommand(
          s.memory,
          scope,
          { command: "create", path, file_text: "fact", expectedRevision: 0, everyRoleQuote: "for all my roles" },
          context,
        ),
      ).toEqual({ ok: true, path, revision: 1 });
    expect(s.commit.mock.calls.map(([request]) => request)).toEqual(
      [
        { scope: "bot", botId: "bot", path: "MEMORY.md" },
        { scope: "user", path: "prefs.md" },
        { scope: "group", groupId: "group", path: "NOTES.md" },
      ].map((target) => ({
        ...target,
        content: "fact",
        expectedRevision: 0,
        sourceRunId: "run",
        sourceThreadId: "thread",
      })),
    );
  });

  it("keeps an addition to account memory with the role unless the recruiter said it applies to every role", async () => {
    // Stage 12-19: a role's job post and "no one at Samsung" were saved to account memory.
    const s = store();
    const out = await runMemoryCommand(
      s.memory,
      { ...scope, roleMemoryPage },
      { command: "create", path: "/memories/account/prefs.md", file_text: "No one at Samsung", expectedRevision: 0, everyRoleQuote: null },
      context,
    );
    expect(out).toMatchObject({ ok: true, path: "/memories/conversation/preferences.md", savedFor: "this role", revision: 1, roleMemoryPage: `${roleMemoryPage}&note=doc-0` });
    expect(s.docs).toEqual([
      expect.objectContaining({ scope: "group", groupId: "group", path: "preferences.md", content: "No one at Samsung" }),
    ]);
    // In the main chat, which has no role memory, account memory takes it as before.
    expect(
      await runMemoryCommand(
        s.memory,
        { botId: "bot", runId: "run", threadId: "thread", writable: ["user"] },
        { command: "create", path: "/memories/account/prefs.md", file_text: "Weekly summary on Fridays", expectedRevision: 0 },
        context,
      ),
    ).toEqual({ ok: true, path: "/memories/account/prefs.md", revision: 1 });
  });

  it("writes only the folders the conversation may write, and still reads every folder", async () => {
    const s = store([
      { scope: "bot", botId: "bot", path: "MEMORY.md", content: "role lead's", revision: 1 },
    ]);
    const accountOnly = { ...scope, writable: ["user" as const] };
    for (const args of [
      { command: "create", path: "/memories/agent/MEMORY.md", file_text: "x", expectedRevision: 1 },
      {
        command: "create",
        path: "/memories/conversation/x.md",
        file_text: "x",
        expectedRevision: 0,
      },
      {
        command: "rename",
        old_path: "/memories/agent/MEMORY.md",
        new_path: "/memories/account/MEMORY.md",
        expectedRevision: 1,
      },
    ])
      expect(await runMemoryCommand(s.memory, accountOnly, args, context)).toEqual({
        error: expect.stringContaining("/memories/account"),
      });
    expect(s.commit).not.toHaveBeenCalled();
    expect(
      await runMemoryCommand(
        s.memory,
        accountOnly,
        { command: "view", path: "/memories/agent/MEMORY.md" },
        context,
      ),
    ).toMatchObject({ content: "role lead's" });
    expect(
      await runMemoryCommand(
        s.memory,
        accountOnly,
        {
          command: "create",
          path: "/memories/account/MEMORY.md",
          file_text: "Team: A",
          expectedRevision: 0,
        },
        context,
      ),
    ).toMatchObject({ ok: true });
  });

  it("never reaches another bot's or another conversation's documents", async () => {
    const s = store([
      { scope: "bot", botId: "other-bot", path: "MEMORY.md", content: "theirs", revision: 3 },
      { scope: "group", groupId: "other-group", path: "NOTES.md", content: "theirs", revision: 2 },
    ]);
    expect(
      await runMemoryCommand(
        s.memory,
        scope,
        { command: "view", path: "/memories/agent/MEMORY.md" },
        context,
      ),
    ).toEqual({ path: "/memories/agent/MEMORY.md", content: "", revision: 0 });
    expect(
      await runMemoryCommand(s.memory, scope, { command: "view", path: "/memories" }, context),
    ).toEqual({
      path: "/memories",
      folders: { "/memories/agent": [], "/memories/account": [], "/memories/conversation": [] },
    });
    // Outside a group conversation there is no conversation memory to read or write.
    const direct = { botId: "bot", runId: "run", threadId: "thread" };
    expect(
      await runMemoryCommand(
        s.memory,
        direct,
        {
          command: "create",
          path: "/memories/conversation/NOTES.md",
          file_text: "x",
          expectedRevision: 2,
        },
        context,
      ),
    ).toEqual({ error: "Conversation memory exists only in a group conversation." });
    expect(s.commit).not.toHaveBeenCalled();
  });

  it("refuses a stale revision and returns the current one", async () => {
    const s = store([{ scope: "user", path: "prefs.md", content: "Berlin\n", revision: 4 }]);
    expect(
      await runMemoryCommand(
        s.memory,
        scope,
        {
          command: "str_replace",
          path: "/memories/account/prefs.md",
          old_str: "Berlin",
          new_str: "Munich",
          expectedRevision: 3,
        },
        context,
      ),
    ).toEqual({ error: new MemoryRevisionConflictError().message, currentRevision: 4 });
    expect(s.docs[0]?.content).toBe("Berlin\n");
  });

  it("edits, inserts, deletes and renames through revisions", async () => {
    const s = store([
      { scope: "bot", botId: "bot", path: "MEMORY.md", content: "a\nb", revision: 1 },
    ]);
    const run = (args: Record<string, unknown>) => runMemoryCommand(s.memory, scope, args, context);
    await run({
      command: "str_replace",
      path: "/memories/agent/MEMORY.md",
      old_str: "b",
      new_str: "c",
      expectedRevision: 1,
    });
    await run({
      command: "insert",
      path: "/memories/agent/MEMORY.md",
      insert_line: 1,
      insert_text: "x",
      expectedRevision: 2,
    });
    expect(await run({ command: "view", path: "/memories/agent/MEMORY.md" })).toEqual({
      path: "/memories/agent/MEMORY.md",
      content: "a\nx\nc",
      revision: 3,
    });
    expect(
      await run({
        command: "rename",
        old_path: "/memories/agent/MEMORY.md",
        new_path: "/memories/account/MEMORY.md",
        expectedRevision: 3,
      }),
    ).toEqual({ ok: true, path: "/memories/account/MEMORY.md" });
    expect(await run({ command: "view", path: "/memories" })).toEqual({
      path: "/memories",
      folders: {
        "/memories/agent": [],
        "/memories/account": [{ path: "/memories/account/MEMORY.md", revision: 1, characters: 5 }],
        "/memories/conversation": [],
      },
    });
    // Delete keeps the history: an empty revision, listed as gone.
    expect(
      await run({ command: "delete", path: "/memories/account/MEMORY.md", expectedRevision: 1 }),
    ).toEqual({
      ok: true,
      path: "/memories/account/MEMORY.md",
      revision: 2,
    });
    expect(
      await run({ command: "delete", path: "/memories/account/MEMORY.md", expectedRevision: 2 }),
    ).toEqual({
      error: "path names no file",
    });
  });

  it("requires a deliberate source choice for role index edits and commits only a verified selection", async () => {
    const s = store();
    const version = { id: "selected", version: 2, hash: "abcdef" };
    const resolveDraftVersion = vi.fn(async (id: string) => {
      if (id !== version.id) throw new Error("Artifact unavailable in this role");
      return version;
    });
    const role = { ...scope, resolveDraftVersion, roleMemoryPage };
    const path = "/memories/conversation/MEMORY.md";
    const write = (args: Record<string, unknown>) =>
      runMemoryCommand(s.memory, role, args, context);
    const create = {
      command: "create",
      path,
      expectedRevision: 0,
      file_text: "Keep this draft for later.",
    };
    // The refusal and the tool text name an attach_file call that validates: path is required.
    const refusal = await write(create);
    for (const text of [JSON.stringify(refusal), MEMORY_TOOL.description])
      expect(text).toMatch(/attach_file \(?(?:with )?sourceMessageId, path[^;]*as selectedDraftArtifactId/);
    await expect(write({ ...create, selectedDraftArtifactId: "wrong-role" })).rejects.toThrow(
      "unavailable",
    );
    expect(s.commit).not.toHaveBeenCalled();
    expect(
      await write({
        ...create,
        file_text: "Previously confirmed fact.",
        selectedDraftArtifactId: null,
      }),
    ).toEqual({ ok: true, path, revision: 1, roleMemoryPage: `${roleMemoryPage}&note=doc-0` });
    expect(await write({ command: "view", path })).toEqual({
      path, content: "Previously confirmed fact.", revision: 1, roleMemoryPage: `${roleMemoryPage}&note=doc-0`,
    });
    expect(await write({ command: "view", path: "/memories/account/MEMORY.md" }))
      .not.toHaveProperty("roleMemoryPage");
    expect(
      await write({
        command: "insert",
        path,
        expectedRevision: 1,
        insert_line: 1,
        insert_text: "Show it to the recruiter once there are eligible recipients.",
        selectedDraftArtifactId: "selected",
      }),
    ).toMatchObject({ revision: 2, selectedDraft: version });
    expect(s.docs[0]?.content).toContain("Previously confirmed fact.");
    expect(s.docs[0]?.content).toContain(
      "eligible recipients.\nSelected draft: artifactId=selected",
    );
    expect(
      await write({
        command: "str_replace",
        path,
        expectedRevision: 1,
        old_str: "Previously confirmed fact.",
        new_str: "Changed",
        selectedDraftArtifactId: null,
      }),
    ).toHaveProperty("error");
    expect(s.docs[0]?.revision).toBe(2);
    const renamed = "/memories/conversation/notes.md";
    expect(await write({ command: "rename", old_path: path, new_path: renamed, expectedRevision: 2 }))
      .toEqual({ ok: true, path: renamed, revision: 1, roleMemoryPage: `${roleMemoryPage}&note=doc-1` });
    expect(await write({ command: "delete", path: renamed, expectedRevision: 1 }))
      .not.toHaveProperty("roleMemoryPage");
    expect(await write({ command: "view", path: renamed })).not.toHaveProperty("roleMemoryPage");
    expect(
      await write({
        ...create,
        path: "/memories/account/MEMORY.md",
        selectedDraftArtifactId: "selected",
      }),
    ).toHaveProperty("error");
  });

  it("bounds a shared file", async () => {
    const s = store();
    expect(
      await runMemoryCommand(
        s.memory,
        scope,
        {
          command: "create",
          path: "/memories/account/x.md",
          file_text: "x".repeat(4_001),
          expectedRevision: 0,
        },
        context,
      ),
    ).toEqual({ error: expect.stringContaining("4000") });
  });
});

describe("applyMemoryEdit", () => {
  const doc = "# Notes\n\nPrefers Berlin.\nAvoids agencies.\n";
  it("replaces a unique match and keeps the rest of the document", () => {
    expect(applyMemoryEdit(doc, { find: "Prefers Berlin.", replace: "Prefers Munich." })).toEqual({
      content: "# Notes\n\nPrefers Munich.\nAvoids agencies.\n",
    });
  });
  it("rejects a missing match without echoing the document", () => {
    const result = applyMemoryEdit(doc, { find: "Prefers Paris.", replace: "x" });
    expect(result).toHaveProperty("error");
    expect(JSON.stringify(result)).not.toContain("Berlin");
  });
  it("rejects an ambiguous match", () => {
    expect(applyMemoryEdit(doc, { find: "s", replace: "x" })).toEqual({
      error: expect.stringContaining("more than one place"),
    });
  });
  it("inserts after a line and refuses one past the end", () => {
    expect(insertMemoryLines("a\nb", 0, "top")).toEqual({ content: "top\na\nb" });
    expect(insertMemoryLines("", 0, "first")).toEqual({ content: "first" });
    expect(insertMemoryLines("a", 2, "x")).toHaveProperty("error");
  });
});
