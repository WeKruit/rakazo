import { createHash } from "node:crypto";
import type { AdapterContext, MemorySnapshot, MemoryStore } from "@rakazo/adapter-kit";
import { describe, expect, it, vi } from "vitest";
import { loadAgentMemoryContext } from "./memory-context.js";

const context: AdapterContext = {
  operationId: "run-1",
  traceId: "run-1",
  spaceId: "workspace-1",
  userId: "user-1",
  botId: "bot-1",
  runId: "run-1",
  signal: new AbortController().signal,
};

type Scope = "bot" | "user" | "group";

describe("agent memory context", () => {
  it("loads each MEMORY.md and the account preferences in full and lists every other file", async () => {
    const read = vi.fn(async ({ scope }: { scope: Scope }) =>
      snapshot(
        {
          user: [
            document("u-index", "MEMORY.md", "Signature: Ana", 2, "2026-08-15T12:00:00.000Z"),
            document("u-prefs", "preferences/recruiting-collaboration.md", "No agencies", 4, ""),
            document("u-template", "templates/first-email.md", "Hi {name}\nline two", 1, ""),
          ],
          group: [document("g-index", "MEMORY.md", "Q: remote? A: hybrid, 2 days", 3, "")],
          bot: [
            document("b-index", "MEMORY.md", "Prefers short lists", 1, ""),
            document("b-work", "work.md", "asked 20", 5, "2026-08-16T12:00:00.000Z"),
          ],
        }[scope],
      ),
    );

    const result = await loadAgentMemoryContext(
      storeWith(read),
      "bot-1",
      context,
      undefined,
      undefined,
      "group-1",
    );

    expect(read).toHaveBeenCalledWith({ scope: "bot", botId: "bot-1" }, context);
    expect(read).toHaveBeenCalledWith({ scope: "user" }, context);
    expect(read).toHaveBeenCalledWith({ scope: "group", groupId: "group-1" }, context);
    const text = result.text!;
    const order = [
      "## /memories/account/preferences/recruiting-collaboration.md (revision 4, 1 lines)\nNo agencies",
      "## /memories/account/MEMORY.md (revision 2, updated 2026-08-15, 1 lines)\nSignature: Ana",
      "## /memories/conversation/MEMORY.md (revision 3, 1 lines)\nQ: remote? A: hybrid, 2 days",
      "## /memories/agent/MEMORY.md (revision 1, 1 lines)\nPrefers short lists",
      "Other files, not shown:\n- /memories/account/templates/first-email.md (revision 1, 2 lines)\n- /memories/agent/work.md (revision 5, updated 2026-08-16, 1 lines)",
    ].map((part) => text.indexOf(part));
    expect(order.every((index) => index >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect(text).not.toContain("Hi {name}");
    expect(text).not.toContain("asked 20");
    expect(text.startsWith("<memory>")).toBe(true);
    expect(text.endsWith("</memory>")).toBe(true);
    expect(Object.fromEntries(result.documents.map((doc) => [doc.id, doc.disposition]))).toEqual({
      "u-index": "included",
      "u-prefs": "included",
      "u-template": "listed",
      "g-index": "included",
      "b-index": "included",
      "b-work": "listed",
    });
  });

  it("reads the conversation's memory only when the run is in a group", async () => {
    const read = vi.fn(async ({ scope }: { scope: Scope }) =>
      snapshot(scope === "group" ? [document("g", "MEMORY.md", "decided", 1, "")] : []),
    );

    const direct = await loadAgentMemoryContext(storeWith(read), "bot-1", context);
    expect(direct).toEqual({ documents: [] });
    expect(read).toHaveBeenCalledTimes(2);

    const group = await loadAgentMemoryContext(
      storeWith(read),
      "bot-1",
      context,
      undefined,
      undefined,
      "group-1",
    );
    expect(group.text).toContain(
      "## /memories/conversation/MEMORY.md (revision 1, 1 lines)\ndecided",
    );
  });

  it("loads the first 200 lines and stays within the byte budget without splitting characters", async () => {
    const long = Array.from({ length: 250 }, (_, index) => `line ${index + 1}`).join("\n");
    const lines = await loadAgentMemoryContext(
      storeWith(async ({ scope }: { scope: Scope }) =>
        snapshot(scope === "bot" ? [document("b", "MEMORY.md", long, 1, "")] : []),
      ),
      "bot-1",
      context,
    );
    expect(lines.text).toContain(
      "line 200\n\nShown in part (first lines only): /memories/agent/MEMORY.md.",
    );
    expect(lines.text).not.toContain("line 201");
    expect(lines.documents[0]).toMatchObject({ disposition: "truncated" });

    const bytes = await loadAgentMemoryContext(
      storeWith(async ({ scope }: { scope: Scope }) =>
        snapshot(
          scope === "user"
            ? [document("u", "MEMORY.md", "🙂".repeat(200), 1, "")]
            : scope === "bot"
              ? [document("b", "MEMORY.md", "never fits", 1, "")]
              : [],
        ),
      ),
      "bot-1",
      context,
      400,
    );
    const text = bytes.text!;
    expect(Buffer.byteLength(text.split("\n\nShown in part")[0]!, "utf8")).toBeLessThanOrEqual(400);
    expect(text).not.toContain("�");
    expect(text).not.toContain("never fits");
    expect(text).toContain(
      "Shown in part (first lines only): /memories/account/MEMORY.md, /memories/agent/MEMORY.md.",
    );
    expect(bytes.documents.map((doc) => doc.disposition)).toEqual(["truncated", "budget"]);
  });

  it("neither loads nor lists deleted files", async () => {
    const read = vi.fn(async ({ scope }: { scope: Scope }) =>
      snapshot(
        scope === "bot"
          ? [document("b", "MEMORY.md", "", 2, ""), document("o", "old.md", " \n\t　", 3, "")]
          : [],
      ),
    );
    const result = await loadAgentMemoryContext(storeWith(read), "bot-1", context);
    expect(result.text).toBeUndefined();
    expect(result.documents.map((doc) => doc.disposition)).toEqual(["empty", "empty"]);
  });

  it("names how many files were left off a long list", async () => {
    const files = Array.from({ length: 103 }, (_, index) =>
      document(`f${index}`, `notes/${String(index).padStart(3, "0")}.md`, "x", 1, ""),
    );
    const result = await loadAgentMemoryContext(
      storeWith(async ({ scope }: { scope: Scope }) => snapshot(scope === "bot" ? files : [])),
      "bot-1",
      context,
    );
    expect(result.text).toContain("- /memories/agent/notes/099.md");
    expect(result.text).not.toContain("notes/100.md");
    expect(result.text).toContain("- and 3 more files");
  });

  it("redacts paths and bodies while hashing the stored version", async () => {
    const content = "secret-body";
    const read = vi.fn(async ({ scope }: { scope: Scope }) =>
      snapshot(scope === "bot" ? [document("doc", "MEMORY.md", content, 3, "")] : []),
    );
    const redact = (value: string) => (value.startsWith("secret-") ? "[redacted]" : value);
    const result = await loadAgentMemoryContext(
      storeWith(read),
      "bot-1",
      context,
      undefined,
      redact,
    );

    expect(result.text).toContain("## /memories/agent/MEMORY.md (revision 3, 1 lines)\n[redacted]");
    expect(result.documents).toEqual([
      {
        id: "doc",
        scope: "bot",
        path: "MEMORY.md",
        revision: 3,
        sha256: createHash("sha256").update(content, "utf8").digest("hex"),
        includedContent: "[redacted]",
        disposition: "included",
      },
    ]);
    expect(JSON.stringify(result)).not.toContain("secret-");
  });
});

function document(id: string, path: string, content: string, revision: number, updatedAt: string) {
  return { id, path, content, revision, updatedAt };
}

function snapshot(documents: MemorySnapshot["documents"]): MemorySnapshot {
  return { documents };
}

function storeWith(read: (request: { scope: Scope }) => Promise<MemorySnapshot>): MemoryStore {
  return { read } as unknown as MemoryStore;
}
