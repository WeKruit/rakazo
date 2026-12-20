import { beforeEach, expect, it, vi } from "vitest";
import type { ToolCall } from "../../../tools/_kit/contract.js";
import type { RecruitingToolDeps } from "./turn.js";
import { showSavedRoleEmails } from "./show-role-emails.js";

const mocks = vi.hoisted(() => ({ turn: vi.fn(), publish: vi.fn() }));
vi.mock("./turn.js", () => ({ loadTurn: mocks.turn }));
vi.mock("../../runtime/run-projection.js", () => ({ publishMessage: mocks.publish }));
const findSender = vi.fn();
const deps = {
  prisma: { recruitingSendingMailbox: { findFirst: findSender } },
} as unknown as RecruitingToolDeps;
const call = {
  operationId: "run",
  invocationId: "call-1",
  scope: { userId: "user", spaceId: "space" },
} as ToolCall;
const steps = [
  { subject: "Growth Marketing Lead, remote US", body: "Hi {{firstName}},\n\nFirst.", delay_days: 0 },
  { subject: "", body: "Following up.", delay_days: 3 },
];
const saved = (result: Record<string, unknown>) => ({
  structuredContent: { source: "local_native_instantly_rest", result },
});
beforeEach(() => {
  vi.clearAllMocks();
  mocks.turn.mockResolvedValue({ run: { id: "run", trigger: "user" } });
  mocks.publish.mockResolvedValue({ id: "shown" });
});

it("shows the role's emails as saved, in order, from the sender's name", async () => {
  findSender.mockResolvedValue({ displayName: "Alex Morgan" });
  const shown = await showSavedRoleEmails(deps, call, { steps }, saved({
    created: true, adopted: false, eaccount: "sender@example.test",
  }));
  expect(shown).toEqual({ emails: 2 });
  expect(mocks.publish.mock.calls[0]![3]).toEqual([
    {
      kind: "role_emails",
      from: "Alex Morgan",
      emails: [
        { subject: steps[0]!.subject, body: steps[0]!.body },
        { subject: "", body: "Following up.", daysAfter: 3 },
      ],
    },
  ]);
  // The same call again (a replay) finds its message already in the chat.
  mocks.publish.mockRejectedValueOnce({ code: "P2002" });
  expect(await showSavedRoleEmails(deps, call, { steps }, saved({ stepsSaved: true }))).toEqual({
    emails: 2,
  });
  expect(mocks.publish.mock.calls[1]![5]).toBe(mocks.publish.mock.calls[0]![5]);
});

it("shows nothing when the save wrote no emails", async () => {
  for (const [args, result] of [
    [{}, saved({ created: true })],
    [{ steps }, saved({ created: false, adopted: true })],
    [{ steps }, saved({ created: false, stepsSaved: false, stepsNotSaved: "Not changed" })],
    [{ steps, recipients: ["ada@example.test"] }, saved({ ownEmailSavedFor: ["ada@example.test"] })],
  ] as const)
    expect(await showSavedRoleEmails(deps, call, args, result)).toBeNull();
  expect(mocks.publish).not.toHaveBeenCalled();
  // A run whose messages stay out of the chat shows nothing either.
  mocks.publish.mockResolvedValueOnce(null);
  expect(await showSavedRoleEmails(deps, call, { steps }, saved({ saved: true }))).toBeNull();
  expect(mocks.publish).toHaveBeenCalledTimes(1);
});
