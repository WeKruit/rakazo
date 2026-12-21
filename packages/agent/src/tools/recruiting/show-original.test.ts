import { inboxMessagePath, inboxThreadKey } from "@rakazo/contracts";
import { beforeEach, it, expect, vi } from "vitest";
import type { ToolCall } from "../../../tools/_kit/contract.js";
import type { RecruitingToolDeps } from "./turn.js";
import { showGmailOriginal } from "./show-original.js";

const mocks = vi.hoisted(() => ({ turn: vi.fn(), publish: vi.fn() }));
vi.mock("./turn.js", () => ({ loadTurn: mocks.turn, turnLanguage: async () => "en" }));
vi.mock("../../runtime/run-projection.js", () => ({ publishMessage: mocks.publish }));
const deps = {
  prisma: { message: { findFirst: async () => ({ id: "shown" }) } },
} as unknown as RecruitingToolDeps;
const call = { operationId: "run" } as ToolCall;
const id = "c47a187dedf746c7",
  owner = "account-chat";
const key = inboxThreadKey({
  sourceId: "gmail",
  organizationId: null,
  mailbox: "recruiter@example.test",
  threadId: "958c118f00303ea5",
});
const path = inboxMessagePath(owner, key, id);
const original = (id: string, inboxUrl: string) => ({ structuredContent: { id, inboxUrl } });
const run = { id: "run", trigger: "user", botId: "bot" };
const turn = { run, accountWide: true, turnMessage: { role: "user" }, thread: { id: owner } };
beforeEach(() => {
  vi.clearAllMocks();
  mocks.turn.mockResolvedValue(turn);
  mocks.publish.mockResolvedValue({ id: "shown" });
});
it("publishes the selected authorized original as a durable clickable chat link and recognizes replays", async () => {
  const shown = await showGmailOriginal(deps, call, id, original(id, path));
  expect(shown).toEqual({ messageId: id, inboxUrl: path, label: "Open original email" });
  const invocation = mocks.publish.mock.calls[0]!;
  expect(invocation[3]).toEqual([{ kind: "text", text: `[Open original email](${path})` }]);
  mocks.publish.mockRejectedValueOnce({ code: "P2002" });
  expect(await showGmailOriginal(deps, call, id, original(id, path))).toEqual(shown);
  expect(mocks.publish.mock.calls[1]![5]).toBe(invocation[5]);
});
it("identifies separate originals in the same thread by their actual sender and time", async () => {
  const link = (messageId: string, sender: string, date: string) =>
    showGmailOriginal(deps, call, messageId, {
      structuredContent: {
        id: messageId,
        sender,
        date,
        inboxUrl: inboxMessagePath(owner, key, messageId),
      },
    });
  const sent = await link("sent", "owner@example.test", "2026-12-02T07:15:27Z");
  const reply = await link(
    "reply",
    "Candidate [Recruiting] <reply@example.test>",
    "2026-12-02T07:16:49Z",
  );
  expect(sent?.label).toBe(
    "Open email from owner@example.test · 2026-12-02 07:15:27 UTC",
  );
  expect(reply?.label).toBe(
    "Open email from Candidate [Recruiting] <reply@example.test> · 2026-12-02 07:16:49 UTC",
  );
  expect(mocks.publish.mock.calls[1]![3]).toEqual([
    {
      kind: "text",
      text: `[Open email from Candidate \\[Recruiting\\] \\<reply@example.test\\> · 2026-12-02 07:16:49 UTC](${reply?.inboxUrl})`,
    },
  ]);
});

it("shows the admitted original inside its assigned role while rejecting links owned by another conversation", async () => {
  const sourceRole = "infra-role";
  const thread = { id: "infra-chat", activeRecruitingRoleId: sourceRole };
  const roleTurn = { ...turn, accountWide: false, thread };
  const roleUrl = inboxMessagePath(sourceRole, key, id);
  mocks.turn.mockResolvedValue(roleTurn);
  expect(await showGmailOriginal(deps, call, id, original(id, path))).toBeNull();
  expect(await showGmailOriginal(deps, call, id, original(id, inboxMessagePath("security-role", key, id)))).toBeNull();
  expect(await showGmailOriginal(deps, call, id, original(id, roleUrl))).toMatchObject({
    messageId: id, inboxUrl: roleUrl,
  });
  expect(mocks.publish).toHaveBeenCalledTimes(1);
});

it("leaves private and background work out of the chat and refuses mismatched anchors", async () => {
  for (const changed of [
    { accountWide: false },
    { turnMessage: null },
    { run: { ...run, trigger: "recruiting_checkin" } },
  ]) {
    mocks.turn.mockResolvedValueOnce({ ...turn, ...changed });
    expect(await showGmailOriginal(deps, call, id, original(id, path))).toBeNull();
  }
  for (const result of [
    original("latest-reply", path),
    original(id, inboxMessagePath("other", key, id)),
    original(id, path + "#other"),
    original(id, "https://elsewhere.example" + path),
    { structuredContent: { messages: [] } },
  ]) {
    expect(await showGmailOriginal(deps, call, id, result)).toBeNull();
  }
  expect(mocks.publish).not.toHaveBeenCalled();
});

it("projects full provider plaintext literally and never promotes a partial preview to an original", async () => {
  const body = "Hi — team,\n\n  [portfolio](https://example.test) <draft>…\nCheers,\nAdam\n";
  for (const partial of [false, true]) {
    await showGmailOriginal(deps, call, id, {
      structuredContent: { id, inboxUrl: path, plaintextBody: body, partial },
    });
    const blocks = mocks.publish.mock.lastCall![3];
    expect(blocks.slice(1)).toEqual(partial ? [] : [
      { kind: "card", lines: [{ k: "Original email", v: body }] },
    ]);
  }
});
