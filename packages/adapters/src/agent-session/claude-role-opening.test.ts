import { expect, it, vi } from "vitest";
import { artifactReadFromTool } from "../artifact-read.js";
import { roleRequestParts } from "../recruiting/roles/role-start.js";
import { readOnlyClaudeTurn } from "./claude-read-only.js";
import { reviewClaudeRoleOpening, reviewClaudeRoleQuestion } from "./claude-role-opening.js";

vi.mock("../artifact-read.js", () => ({ artifactReadFromTool: vi.fn() }));
vi.mock("../recruiting/roles/role-start.js", () => ({ roleRequestParts: vi.fn() }));
vi.mock("./claude-read-only.js", () => ({ readOnlyClaudeTurn: vi.fn() }));
const runtime = { openRoleTitles: async () => ["Editor"] } as never;

it("validates the proposed card and its option labels against the selected human messages", async () => {
  const key = { threadId: "current" } as never;
  const source = { messageId: "answer", originalRequestId: "brief" };
  const card = { question: "Create the engineering job?", options: ["Open Engineering", "Cancel"] };
  const original = { words: "Use the name I gave.", earlier: ["The title is Project Atlas · Evening."], files: [], attachments: [] };
  vi.mocked(roleRequestParts).mockResolvedValue(original);
  const check = () => reviewClaudeRoleQuestion({} as never, key, source, card, runtime);
  vi.mocked(readOnlyClaudeTurn).mockResolvedValueOnce({ text: "Project Atlas · Evening", uuid: "00000000-0000-4000-8000-000000000001" });
  expect(await check()).toContain('"Project Atlas · Evening"');
  expect(roleRequestParts).toHaveBeenLastCalledWith({}, "current", { ...source, words: "" }, 0);
  expect(readOnlyClaudeTurn).toHaveBeenLastCalledWith(runtime, expect.any(String), {
    recruiter: original.words, originalRequest: original.earlier, attachedFiles: [], existingRoles: ["Editor"], proposedCard: card,
  });
  vi.mocked(readOnlyClaudeTurn).mockResolvedValueOnce({ text: "Unrelated Role", uuid: "00000000-0000-4000-8000-000000000001" });
  expect(await check()).not.toContain("Unrelated Role");
  vi.mocked(readOnlyClaudeTurn).mockResolvedValueOnce({ text: "CLARIFY", uuid: "00000000-0000-4000-8000-000000000001" });
  expect(await check()).toContain("presents a guessed name");
  vi.mocked(readOnlyClaudeTurn).mockResolvedValueOnce({ text: "OK", uuid: "00000000-0000-4000-8000-000000000001" });
  expect(await check()).toBeUndefined();
});

it("lets Kruit ask about opening a role when the opening review asked for that question", async () => {
  // Branch play 12-07: the opening review returned ASK, the card review returned ASSIGNED, and
  // Kruit told the recruiter it could not open the role.
  vi.mocked(roleRequestParts).mockResolvedValue({ words: "Phoenix ED nurse manager, Arizona RN license", earlier: [], files: [], attachments: [] });
  const card = { question: "Open a role for this?", options: ["Open", "Not yet"] };
  const check = (openingAsked: boolean) =>
    reviewClaudeRoleQuestion({} as never, { threadId: "main" } as never, { messageId: "brief" }, card, runtime, openingAsked);
  vi.mocked(readOnlyClaudeTurn).mockResolvedValue({ text: "ASSIGNED", uuid: "00000000-0000-4000-8000-000000000001" });
  expect(await check(false)).toContain("already assigned this new hiring work");
  expect(await check(true)).toBeUndefined();
  vi.mocked(readOnlyClaudeTurn).mockReset();
});

it("reviews an ordinary composer reply with the native question it resumed and the original brief", async () => {
  const source = {
    messageId: "typed-answer",
    originalRequestId: "brief",
    typedQuestion: { question: "Open this role for the requested work?", options: [{ id: "yes", label: "Open" }] },
  };
  const brief = "Prepare an introduction for the position.";
  const words = "Yes, only for this introduction.";
  vi.mocked(roleRequestParts).mockResolvedValue({ words, earlier: [brief], files: [], attachments: [] });
  vi.mocked(readOnlyClaudeTurn).mockResolvedValue({ text: "CONFIRM", uuid: "00000000-0000-4000-8000-000000000001" });
  const db = { $queryRaw: vi.fn(async () => []) };
  const check = () => reviewClaudeRoleOpening(db as never, { threadId: "current" } as never, source, "Editor", runtime);
  expect(await check()).toMatchObject({ messageId: "typed-answer", originalRequestId: "brief", confirmedOriginalTerms: true });
  expect(readOnlyClaudeTurn).toHaveBeenLastCalledWith(runtime, expect.any(String), expect.objectContaining({
    card: source.typedQuestion, originalRequest: [brief], recruiter: words,
  }));
  vi.mocked(readOnlyClaudeTurn).mockResolvedValue({ text: "ASK", uuid: "00000000-0000-4000-8000-000000000001" });
  expect(await check()).toEqual({ denied: "clarification" });
  vi.mocked(readOnlyClaudeTurn).mockResolvedValueOnce({ text: "UNAVAILABLE", uuid: "00000000-0000-4000-8000-000000000001" });
  expect(await check()).toEqual({ denied: "unavailable" });
});

it("routes an already assigned opening past a redundant consent question", async () => {
  vi.mocked(roleRequestParts).mockResolvedValue({
    words: "Find 100 people for this new client's job.",
    earlier: [],
    files: ["Data Platform.pdf (artifact example)"],
    attachments: [{ name: "Data Platform.pdf", artifactId: "example", messageId: "instruction" }],
  });
  vi.mocked(readOnlyClaudeTurn).mockResolvedValueOnce({
    text: "ASSIGNED", uuid: "00000000-0000-4000-8000-000000000001",
  });
  const response = await reviewClaudeRoleQuestion({} as never, { threadId: "main" } as never,
    { messageId: "instruction" }, { question: "Open the role?" }, runtime);
  expect(response).toContain("already assigned this new hiring work");
});

it("uses a reviewed title only when it occurs in this request's own verified attachment", async () => {
  const attachment = { artifactId: "file", name: "brief.pdf", messageId: "human" };
  const parts = { words: "Open a role from the attached brief.", earlier: [], files: [], attachments: [attachment] };
  const receipt = { text: "Senior Systems Engineer at Quartz", sourceMaterial: { artifact: {} } };
  vi.mocked(artifactReadFromTool).mockResolvedValue(receipt as never);
  vi.mocked(roleRequestParts).mockResolvedValue(parts);
  vi.mocked(readOnlyClaudeTurn).mockResolvedValue({ text: "OPEN\nSenior Systems Engineer", uuid: "00000000-0000-4000-8000-000000000001" });
  const check = () => reviewClaudeRoleOpening({ $queryRaw: async () => [] } as never, { threadId: "home" } as never,
    { messageId: "human" }, "Opening from brief.pdf", { openRoleTitles: async () => [], artifacts: {} } as never);
  expect(await check()).toEqual({ messageId: "human", reviewedTitle: "Senior Systems Engineer" });
  vi.mocked(roleRequestParts).mockResolvedValue({ ...parts, attachments: [{ ...attachment, messageId: "unrelated" }] });
  expect(await check()).toEqual({ denied: "unavailable" });
});
