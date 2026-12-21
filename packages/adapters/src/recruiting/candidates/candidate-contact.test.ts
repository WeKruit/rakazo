import { beforeEach, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({ selected: true, roleId: "role" as string | null }));
vi.mock("@rakazo/domain/roles", async (original) => ({
  ...(await original<typeof import("@rakazo/domain/roles")>()),
  readRoleDecisionPeople: vi.fn(async (_tx, _actor, _role, keys) =>
    db.selected ? [{ candidateKey: keys[0], requestedKey: keys[0] }] : []),
  getRecruitingWorkspaceRoleId: vi.fn(async () => db.roleId),
}));
const stops = vi.hoisted(() => ({
  stopped: new Set<string>(),
  recordContactStop: vi.fn(async (_p: unknown, _c: unknown, email: string) => {
    stops.stopped.add(email);
  }),
  liftContactStop: vi.fn(async (_p: unknown, _c: unknown, email: string) =>
    stops.stopped.delete(email),
  ),
}));
vi.mock("../../outreach-stops.js", () => ({
  roleAddressBook: vi.fn(async () => () => ["ada@x.test", "ada@work.test"]),
  outreachStops: vi.fn(
    async (_p: unknown, _c: unknown, _r: unknown, emails: string[]) =>
      new Map(emails.filter((email) => stops.stopped.has(email)).map((e) => [e, "do_not_contact"])),
  ),
  recordContactStop: stops.recordContactStop,
  liftContactStop: stops.liftContactStop,
}));

import { outreachStops, roleAddressBook } from "../../outreach-stops.js";
import { executeCandidateContact } from "./candidate-contact.js";

const actor = { userId: "user", spaceId: "space" } as never;
const target = { kind: "bot", botId: "bot", threadId: "thread" } as const;
function setup(options: { candidate?: boolean; mail?: boolean } = {}) {
  const calls: { tool: string; args: Record<string, unknown> }[] = [];
  const execute = vi.fn(async function* (call: { tool: string; args: Record<string, unknown> }) {
    calls.push(call);
    const email = String(call.args.email);
    if (call.args.allow_again) stops.stopped.delete(email);
    else stops.stopped.add(email);
    yield { type: "result" as const, data: { structuredContent: { result: {
      email, stopped: !call.args.allow_again, contactScope: "person_across_account",
    } } } };
  });
  db.selected = options.candidate !== false;
  const prisma = {
    $transaction: async (fn: (tx: unknown) => unknown) => fn(prisma),
    recruitingCandidate: {
      findFirst: vi.fn(async () =>
        options.candidate === false ? null : { candidateKey: "ada", occurrences: [] },
      ),
    },
    run: { findFirst: vi.fn(async () => ({ id: "run", botId: "bot" })) },
    mcpServer: {
      findMany: vi.fn(async () =>
        options.mail === false ? [] : [{ assignments: [{ botId: "bot", allowAllTools: true }], id: "mail", revision: 1 }],
      ),
    },
  };
  const deps = {
    prisma: prisma as never,
    connectors: { execute } as never,
    reauthorize: vi.fn(async () => target),
    stillAuthorized: vi.fn(async () => true),
  };
  const run = (action: "read" | "stop" | "allow_again", candidateKey = "ada") =>
    executeCandidateContact(deps, actor, target, { roleId: "role", candidateKey, action });
  return { calls, run, prisma, execute };
}
beforeEach(() => {
  db.roleId = "role";
  stops.stopped.clear();
  vi.clearAllMocks();
});

// Plan R4 E25: "don't contact this person again" had no control on the page; it needed typing.
it("stops every address of the role's person through the agent's own stop, and takes it back", async () => {
  const { calls, run } = setup();
  await expect(run("stop")).resolves.toEqual({
    candidateKey: "ada",
    addresses: ["ada@x.test", "ada@work.test"],
    stopped: true,
    stoppedAddresses: ["ada@x.test", "ada@work.test"],
  });
  expect(calls).toEqual([
    expect.objectContaining({
      tool: "native_instantly_pause_campaign",
      args: { email: "ada@x.test", scope: "account" },
    }),
    expect.objectContaining({
      tool: "native_instantly_pause_campaign",
      args: { email: "ada@work.test", scope: "account" },
    }),
  ]);
  await expect(run("allow_again")).resolves.toMatchObject({ stopped: false, stoppedAddresses: [] });
  expect(calls.slice(2).map((call) => call.args)).toEqual([
    { email: "ada@x.test", allow_again: true, scope: "account" },
    { email: "ada@work.test", allow_again: true, scope: "account" },
  ]);
});

it("records the stop itself when no mail connection can hold the person", async () => {
  const { calls, run } = setup({ mail: false });
  await expect(run("stop")).resolves.toMatchObject({ stopped: true });
  expect(calls).toEqual([]);
  expect(stops.recordContactStop).toHaveBeenCalledTimes(2);
});

it("uses one authorized bot per server and lifts the account stop only once per address", async () => {
  const { run, prisma, calls } = setup();
  prisma.mcpServer.findMany.mockResolvedValue(["first", "second"].map(id => ({
    id, revision: 1, assignments: [{ botId: "bot", allowAllTools: true }, { botId: "other", allowAllTools: true }],
  })));
  await expect(run("stop")).resolves.toMatchObject({ stopped: true });
  expect(calls).toHaveLength(4);
  await expect(run("allow_again")).resolves.toMatchObject({ stopped: false });
  expect(calls.filter(call => call.args.allow_again)).toHaveLength(2);
  prisma.mcpServer.findMany.mockResolvedValue([{ id: "first", revision: 1, assignments: [{ botId: "bot", allowAllTools: false }] }]);
  await expect(run("stop")).resolves.toMatchObject({ stopped: false, stoppedAddresses: ["ada@x.test", "ada@work.test"] });
  await expect(run("allow_again")).rejects.toThrow();
  expect(calls).toHaveLength(6);
});

it("keeps local stops without claiming clearance from a failed connection or another address's receipt", async () => {
  const { run, execute } = setup();
  execute.mockImplementationOnce(async function* () { throw new Error("offline"); });
  execute.mockImplementationOnce(async function* () {
    yield { type: "result", data: { structuredContent: { result: {
      stopped: true, email: "another@x.test", contactScope: "person_across_account",
    } } } };
  });
  await expect(run("stop")).resolves.toMatchObject({
    stopped: false, stoppedAddresses: ["ada@x.test", "ada@work.test"],
  });
  expect(stops.recordContactStop).toHaveBeenCalledTimes(2);
});

it("refuses a person outside this conversation's role, or another role", async () => {
  const outside = setup({ candidate: false });
  await expect(outside.run("stop", "someone-else")).rejects.toThrow();
  expect(outside.calls).toEqual([]);
  db.roleId = "other-role";
  const other = setup();
  await expect(other.run("stop")).rejects.toThrow();
  expect(other.calls).toEqual([]);
  expect(other.prisma.recruitingCandidate.findFirst).not.toHaveBeenCalled();
});

it("shows a role-only hold without offering to lift an account-wide stop", async () => {
  vi.mocked(outreachStops).mockResolvedValueOnce(new Map([["ada@x.test", "on_hold"]]));
  const f = setup();
  await expect(f.run("read")).resolves.toMatchObject({
    stopped: false, stoppedAddresses: [], roleStoppedAddresses: ["ada@x.test"],
  });
  expect(outreachStops).toHaveBeenCalledWith(f.prisma, actor, "role", expect.any(Array));
  expect(f.calls).toHaveLength(0);
});

it("reads a direct role contact's stored address when there are no campaign or enrichment addresses", async () => {
  const f = setup();
  f.prisma.recruitingCandidate.findFirst.mockResolvedValueOnce({
    candidateKey: "contact:ada@x.test", occurrences: [], contactEmail: "Ada@x.test",
  } as never);
  vi.mocked(roleAddressBook).mockResolvedValueOnce(() => []);
  vi.mocked(outreachStops).mockResolvedValueOnce(new Map([["ada@x.test", "on_hold"]]));
  await expect(f.run("read", "contact:ada@x.test")).resolves.toMatchObject({
    addresses: ["ada@x.test"], roleStoppedAddresses: ["ada@x.test"], stopped: false,
  });
});
