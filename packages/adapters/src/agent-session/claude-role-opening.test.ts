import { expect, it, vi } from "vitest";
import { roleRequestParts } from "../role-start.js";
import { readOnlyClaudeTurn } from "./claude-read-only.js";
import { reviewClaudeRoleOpening, reviewClaudeRoleQuestion } from "./claude-role-opening.js";

vi.mock("../role-start.js", () => ({ roleRequestParts: vi.fn() }));
vi.mock("./claude-read-only.js", () => ({ readOnlyClaudeTurn: vi.fn() }));

it("validates the proposed card and its option labels against the selected human messages", async () => {
  const key = { threadId: "current" } as never;
  const source = { messageId: "answer", originalRequestId: "brief" };
  const card = { question: "Create the engineering job?", options: ["Open Engineering", "Cancel"] };
  const original = { words: "Use the name I gave.", earlier: ["The title is Project Atlas · Evening."], files: [] };
  vi.mocked(roleRequestParts).mockResolvedValue(original);
  const check = () => reviewClaudeRoleQuestion({} as never, key, source, card, {} as never);
  vi.mocked(readOnlyClaudeTurn).mockResolvedValueOnce({ text: "Project Atlas · Evening", uuid: "00000000-0000-4000-8000-000000000001" });
  expect(await check()).toContain('"Project Atlas · Evening"');
  expect(roleRequestParts).toHaveBeenLastCalledWith({}, "current", { ...source, words: "" }, 0);
  expect(readOnlyClaudeTurn).toHaveBeenLastCalledWith({}, expect.any(String), {
    recruiter: original.words, originalRequest: original.earlier, attachedFiles: original.files, proposedCard: card,
  });
  vi.mocked(readOnlyClaudeTurn).mockResolvedValueOnce({ text: "Unrelated Role", uuid: "00000000-0000-4000-8000-000000000001" });
  expect(await check()).not.toContain("Unrelated Role");
  vi.mocked(readOnlyClaudeTurn).mockResolvedValueOnce({ text: "CLARIFY", uuid: "00000000-0000-4000-8000-000000000001" });
  expect(await check()).toContain("without presenting a guessed name");
  vi.mocked(readOnlyClaudeTurn).mockResolvedValueOnce({ text: "OK", uuid: "00000000-0000-4000-8000-000000000001" });
  expect(await check()).toBeUndefined();
});

it("reviews an ordinary composer reply with the native question it resumed and the original brief", async () => {
  const source = {
    messageId: "typed-answer",
    originalRequestId: "brief",
    typedQuestion: { question: "Open this role for the requested work?", options: [{ id: "yes", label: "Open" }] },
  };
  const brief = "Prepare an introduction for the position.";
  const words = "Yes, only for this introduction.";
  vi.mocked(roleRequestParts).mockResolvedValue({ words, earlier: [brief], files: [] });
  vi.mocked(readOnlyClaudeTurn).mockResolvedValue({ text: "CONFIRM", uuid: "00000000-0000-4000-8000-000000000001" });
  const db = { $queryRaw: vi.fn(async () => []) };
  const check = () => reviewClaudeRoleOpening(db as never, { threadId: "current" } as never, source, "Editor", {} as never);
  expect(await check()).toMatchObject({ messageId: "typed-answer", originalRequestId: "brief", confirmedOriginalTerms: true });
  expect(readOnlyClaudeTurn).toHaveBeenLastCalledWith({}, expect.any(String), expect.objectContaining({
    card: source.typedQuestion, originalRequest: [brief], recruiter: words,
  }));
  vi.mocked(readOnlyClaudeTurn).mockResolvedValue({ text: "ASK", uuid: "00000000-0000-4000-8000-000000000001" });
  expect(await check()).toBeNull();
});

it("routes an already assigned opening past a redundant consent question", async () => {
  vi.mocked(roleRequestParts).mockResolvedValue({
    words: "Find 100 people for this new client's job.",
    earlier: [],
    files: ["Data Platform.pdf (artifact example)"],
  });
  vi.mocked(readOnlyClaudeTurn).mockResolvedValueOnce({
    text: "ASSIGNED", uuid: "00000000-0000-4000-8000-000000000001",
  });
  const response = await reviewClaudeRoleQuestion({} as never, { threadId: "main" } as never,
    { messageId: "instruction" }, { question: "Open the role?" }, {} as never);
  expect(response).toContain("Call new_role");
});
