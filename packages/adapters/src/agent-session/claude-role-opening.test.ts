import { expect, it, vi } from "vitest";
import { roleRequestParts } from "../role-start.js";
import { readOnlyClaudeTurn } from "./claude-read-only.js";
import { reviewClaudeRoleQuestion } from "./claude-role-opening.js";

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
    recruiter: original.words, originalRequest: original.earlier, proposedCard: card,
  });
  vi.mocked(readOnlyClaudeTurn).mockResolvedValueOnce({ text: "Unrelated Role", uuid: "00000000-0000-4000-8000-000000000001" });
  expect(await check()).not.toContain("Unrelated Role");
  vi.mocked(readOnlyClaudeTurn).mockResolvedValueOnce({ text: "CLARIFY", uuid: "00000000-0000-4000-8000-000000000001" });
  expect(await check()).toContain("without presenting a guessed name");
  vi.mocked(readOnlyClaudeTurn).mockResolvedValueOnce({ text: "OK", uuid: "00000000-0000-4000-8000-000000000001" });
  expect(await check()).toBeUndefined();
});
