import { beforeEach, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({ reached: false }));
vi.mock("@rakazo/domain/roles", async (original) => ({
  ...(await original<typeof import("@rakazo/domain/roles")>()),
  getRecruitingWorkspaceRoleId: vi.fn(async () => "role"),
}));
vi.mock("@rakazo/domain/billing", async (original) => ({
  ...(await original<typeof import("@rakazo/domain/billing")>()),
  accountSpend: vi.fn(async () => ({ reached: db.reached })),
}));

import { executeCandidateEmailLookup } from "./candidate-email-lookup.js";
import { withinMonthlyLookups } from "./contact-allowance.js";

const actor = { userId: "user", spaceId: "space" } as never;
const target = { kind: "bot", botId: "bot", threadId: "thread" } as const;
const lookupResult = {
  structuredContent: {
    source: "local_contact_lookup",
    people: [
      {
        name: "Ada",
        linkedin_url: "https://www.linkedin.com/in/ada",
        emails: [{ address: "ada@home.test", type: "personal", status: "valid" }],
        lookups: [{ source: "fullenrich", outcome: "found" }],
      },
      {
        name: "Bo",
        linkedin_url: "https://www.linkedin.com/in/bo",
        emails: [],
        lookups: [{ source: "fullenrich", outcome: "not_found" }],
      },
    ],
    summary: { looked_up: 2, found: 1, verified: 1, paid_lookups: 2 },
  },
};

function setup(stored?: { status: string; result?: unknown; request?: unknown; run?: unknown }) {
  const execute = vi.fn(async function* (_call: unknown, _context: unknown) {
    yield { type: "result" as const, data: lookupResult };
  });
  const prisma = {
    recruitingCandidate: {
      findMany: vi.fn(async () => [
        {
          candidateKey: "ada",
          sourcingName: "Ada",
          contactName: null,
          occurrences: [
            { name: "Ada", company: "Acme", linkedinUrl: "https://www.linkedin.com/in/ada" },
          ],
        },
        {
          candidateKey: "bo",
          sourcingName: "Bo",
          contactName: null,
          occurrences: [{ name: "Bo", company: null, linkedinUrl: "https://linkedin.com/in/bo/" }],
        },
        {
          candidateKey: "cy",
          sourcingName: "Cy",
          contactName: null,
          occurrences: [{ name: "Cy", company: null, linkedinUrl: null }],
        },
        {
          candidateKey: "di",
          sourcingName: "Di",
          contactName: null,
          occurrences: [
            { name: "Di", company: null, linkedinUrl: "https://www.linkedin.com/in/di" },
          ],
        },
      ]),
    },
    botMcpServer: {
      findMany: vi.fn(async () => [
        {
          botId: "bot",
          allowAllTools: false,
          allowedTools: ["enrich_bulk"],
          server: { id: "srv", revision: 3, slug: "contacts" },
        },
      ]),
    },
    run: { findFirst: vi.fn(async () => ({ id: "run" })) },
    externalEffect: {
      findUnique: vi.fn(async () => (stored ? { spaceId: "space", ...stored } : null)),
      create: vi.fn(async (_create: unknown) => ({ id: "effect" })),
      update: vi.fn(async () => ({})),
    },
  };
  const deps = {
    prisma: prisma as never,
    connectors: { execute } as never,
    reauthorize: vi.fn(async () => target),
    stillAuthorized: vi.fn(async () => true),
  };
  const press = () =>
    executeCandidateEmailLookup(deps, actor, target, {
      roleId: "role",
      candidateKeys: ["ada", "bo", "cy", "di"],
      clientNonce: "press-0001",
    });
  return { execute, prisma, press };
}

function storedRequest(roleId = "role", candidateKeys = ["ada", "bo", "cy", "di"]) {
  return [
    "__rakazoCatalogTool",
    "direct",
    {
      route: {
        connectorId: "mcp",
        resourceId: "srv",
        resourceRevision: 3,
        toolName: "native_find_emails",
      },
      args: { pageLookup: { roleId, candidateKeys } },
    },
  ];
}

it("never answers another thread, role or selection with this press's receipt", async () => {
  const run = { userId: "user", spaceId: "space", threadId: "thread" };
  for (const mismatch of [
    { run: { ...run, threadId: "other" } },
    { run: { ...run, userId: "other" } },
    { request: storedRequest("other") },
    { request: storedRequest("role", ["bo"]) },
  ]) {
    const { press, execute } = setup({
      status: "completed",
      result: lookupResult,
      run,
      request: storedRequest(),
      ...mismatch,
    });
    await expect(press()).rejects.toThrow();
    expect(execute).not.toHaveBeenCalled();
  }
});

beforeEach(() => {
  db.reached = false;
  vi.clearAllMocks();
});

// The page's Find email only posted a request into the role chat; nothing happened on the page.
it("runs the agent's find_emails for the people with a LinkedIn link and stores its receipt", async () => {
  const { execute, prisma, press } = setup();
  await expect(press()).resolves.toEqual({
    people: [
      {
        candidateKey: "ada",
        emails: [{ address: "ada@home.test", type: "personal", status: "valid" }],
        outcome: "found",
      },
      { candidateKey: "bo", emails: [], outcome: "none_found" },
      { candidateKey: "cy", emails: [], outcome: "no_profile" },
      // Left out of the lookup's answer: past the account's lookups for this month.
      { candidateKey: "di", emails: [], outcome: "over_monthly_limit" },
    ],
    paidLookups: 2,
  });
  expect(execute).toHaveBeenCalledOnce();
  expect(execute.mock.calls[0]![0]).toMatchObject({
    tool: "native_find_emails",
    route: {
      connectorId: "mcp",
      resourceId: "srv",
      resourceRevision: 3,
      toolName: "native_find_emails",
    },
    args: {
      people: [
        { name: "Ada", linkedin_url: "https://www.linkedin.com/in/ada", company: "Acme" },
        { name: "Bo", linkedin_url: "https://linkedin.com/in/bo/" },
        { name: "Di", linkedin_url: "https://www.linkedin.com/in/di" },
      ],
    },
  });
  expect(execute.mock.calls[0]![1]).toMatchObject({ botId: "bot", runId: "run" });
  expect(prisma.externalEffect.create.mock.calls[0]![0]).toMatchObject({
    data: {
      runId: "run",
      kind: "mcp__contacts__find_emails",
      status: "intended",
      request: storedRequest(),
    },
  });
  expect(prisma.externalEffect.update).toHaveBeenCalledWith({
    where: { id: "effect" },
    data: { status: "completed", result: lookupResult },
  });
});

it("answers the same press again from its stored receipt without a second lookup", async () => {
  const { execute, prisma, press } = setup({
    status: "completed",
    result: lookupResult,
    request: storedRequest(),
    run: { userId: "user", spaceId: "space", threadId: "thread" },
  });
  await expect(press()).resolves.toMatchObject({ paidLookups: 2 });
  expect(execute).not.toHaveBeenCalled();
  expect(prisma.externalEffect.create).not.toHaveBeenCalled();
});

it("does not look anyone up once the account reached its monthly limit", async () => {
  db.reached = true;
  const { execute, prisma, press } = setup();
  await expect(press()).rejects.toThrow("monthly spending limit");
  expect(execute).not.toHaveBeenCalled();
  expect(prisma.externalEffect.create).not.toHaveBeenCalled();
});

// User rule 2026-12-18: anyone can be looked up, up to the plan's new people per month.
it("looks up new people only while the month has room; known people and no-profile ones are free", async () => {
  const queryRaw = vi
    .fn()
    .mockResolvedValueOnce([{ exempt: false }])
    .mockResolvedValueOnce([
      {
        planId: "free",
        planName: "Free trial",
        mailboxLimit: 3,
        contactedPeopleLimit: null,
        shortlistLimit: null,
        mailboxes: 3,
        contactedPeople: 0,
        shortlistedPeople: 0,
        purchasedMailboxes: 0,
        emailLookupLimit: 750,
        emailLookups: 749,
      },
    ]);
  const people = [
    { name: "Ada", linkedin_url: "https://www.linkedin.com/in/ada/" },
    { name: "Bo", linkedin_url: "https://linkedin.com/in/bo" },
    { name: "Cy", linkedin_url: "https://linkedin.com/in/cy" },
    { name: "Dee", linkedin_url: "not a profile" },
  ];
  const { input, overMonthlyLimit, month } = await withinMonthlyLookups(
    { $queryRaw: queryRaw } as never,
    { userId: "user" },
    { people },
    {
      emails: new Map([["linkedin:/in/ada", [{ address: "a@x.test" } as never]]]),
      searched: new Map(),
    },
  );
  expect(input.people).toEqual([people[0], people[1], people[3]]);
  expect(overMonthlyLimit).toEqual(["Cy"]);
  expect(month).toEqual({ used: 749, limit: 750 });
});
