import { beforeEach, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({ reached: false, page: vi.fn() }));
vi.mock("./candidate-page.js", async (load) => ({
  ...(await load<typeof import("./candidate-page.js")>()),
  readRecruitingCandidatePage: db.page,
}));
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
  db.page.mockResolvedValue({
    items: ["ada", "bo", "cy", "di"].map((candidateKey) => ({
      candidateKey,
      name: candidateKey[0]!.toUpperCase() + candidateKey.slice(1),
      linkedinUrl:
        candidateKey === "cy"
          ? null
          : candidateKey === "bo"
            ? "https://linkedin.com/in/bo/"
            : `https://www.linkedin.com/in/${candidateKey}`,
      company: candidateKey === "ada" ? "Acme" : null,
    })),
  });
  const prisma = {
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

function storedRequest(
  roleId = "role",
  candidateKeys = ["ada", "bo", "cy", "di"],
  people?: unknown[],
) {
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
      args: { pageLookup: { roleId, candidateKeys }, ...(people ? { people } : {}) },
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
      // Omission alone is not evidence of a limit.
      { candidateKey: "di", emails: [], outcome: "not_looked_up" },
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

it("keeps saved profile evidence, an explicit limit, pending and failed attempts separate", async () => {
  const { press, execute } = setup({
    status: "completed",
    request: storedRequest(undefined, undefined, [
      { name: "Di", linkedin_url: "https://linkedin.com/in/di" },
    ]),
    run: { userId: "user", spaceId: "space", threadId: "thread" },
    result: {
      structuredContent: {
        people: [
          {
            linkedin_url: "https://linkedin.com/in/bo",
            emails: [],
            lookups: [{ outcome: "pending" }],
          },
          {
            linkedin_url: "https://linkedin.com/in/ada",
            emails: [],
            lookups: [{ outcome: "failed" }, { outcome: "skipped" }],
          },
        ],
        summary: { over_monthly_limit: ["Di"], paid_lookups: 1 },
      },
    },
  });
  const contact = { address: "cy@example.test", type: "personal", status: null, origin: "profile" };
  db.page.mockResolvedValueOnce({
    items: [
      { candidateKey: "cy", email: contact.address, contactLookup: contact },
      { candidateKey: "di", name: "Di", linkedinUrl: "https://linkedin.com/in/di" },
      { candidateKey: "bo", name: "Same", linkedinUrl: "https://linkedin.com/in/bo" },
      { candidateKey: "ada", name: "Same", linkedinUrl: "https://linkedin.com/in/ada" },
    ],
  });
  expect((await press()).people).toEqual([
    { candidateKey: "ada", emails: [], outcome: "not_looked_up" },
    { candidateKey: "bo", emails: [], outcome: "still_looking" },
    { candidateKey: "cy", emails: [contact], outcome: "found" },
    { candidateKey: "di", emails: [], outcome: "over_monthly_limit" },
  ]);
  expect(execute).not.toHaveBeenCalled();
});

it("does not assign a name-only limit to namesakes or silently drop missing keys", async () => {
  const { press } = setup({
    status: "completed",
    request: storedRequest(undefined, undefined, [
      { name: "Sam", linkedin_url: "https://linkedin.com/in/ada" },
      { name: "Sam", linkedin_url: "https://linkedin.com/in/bo" },
      { name: "Di", linkedin_url: "https://linkedin.com/in/prior" },
    ]),
    run: { userId: "user", spaceId: "space", threadId: "thread" },
    result: { structuredContent: { people: [], summary: { over_monthly_limit: ["Sam", "Di"] } } },
  });
  db.page.mockResolvedValueOnce({
    items: ["bo", "ada", "di"].map((candidateKey) => ({
      candidateKey,
      name: candidateKey === "di" ? "Di" : "Sam",
      linkedinUrl: `https://linkedin.com/in/${candidateKey}`,
    })),
  });
  expect((await press()).people).toEqual(
    ["ada", "bo", "cy", "di"].map((candidateKey) => ({
      candidateKey,
      emails: [],
      outcome: "not_looked_up",
    })),
  );
});
