import { beforeEach, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({ reached: false }));
vi.mock("@rakazo/db", async (original) => ({
  ...(await original<typeof import("@rakazo/db")>()),
  getRecruitingWorkspaceRoleId: vi.fn(async () => "role"),
  accountSpend: vi.fn(async () => ({ reached: db.reached })),
}));

import { executeCandidateEmailLookup } from "./candidate-email-lookup.js";
import { shortlistedOnly } from "./contact-shortlist.js";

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

function setup(stored?: { status: string; result?: unknown }) {
  const execute = vi.fn(async function* (_call: unknown, _context: unknown) {
    yield { type: "result" as const, data: lookupResult };
  });
  const prisma = {
    recruitingCandidate: {
      findMany: vi.fn(async () => [
        {
          candidateKey: "ada",
          shortlisted: true,
          sourcingName: "Ada",
          contactName: null,
          occurrences: [
            { name: "Ada", company: "Acme", linkedinUrl: "https://www.linkedin.com/in/ada" },
          ],
        },
        {
          candidateKey: "bo",
          shortlisted: true,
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
          shortlisted: false,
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
      { candidateKey: "di", emails: [], outcome: "not_shortlisted" },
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
      ],
    },
  });
  expect(execute.mock.calls[0]![1]).toMatchObject({ botId: "bot", runId: "run" });
  expect(prisma.externalEffect.create.mock.calls[0]![0]).toMatchObject({
    data: { runId: "run", kind: "mcp__contacts__find_emails", status: "intended" },
  });
  expect(prisma.externalEffect.update).toHaveBeenCalledWith({
    where: { id: "effect" },
    data: { status: "completed", result: lookupResult },
  });
});

it("answers the same press again from its stored receipt without a second lookup", async () => {
  const { execute, prisma, press } = setup({ status: "completed", result: lookupResult });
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

// User rule 2026-12-15: only shortlisted people get an email lookup, from every caller.
it("passes only people shortlisted in this account to the lookup and names the rest", async () => {
  const findMany = vi.fn(async () => [{ candidateKey: "linkedin:/in/ada" }]);
  const { input, notShortlisted } = await shortlistedOnly(
    { recruitingCandidate: { findMany } } as never,
    { spaceId: "space", userId: "user" },
    {
      people: [
        { name: "Ada", linkedin_url: "https://www.linkedin.com/in/ada/" },
        { name: "Bo", linkedin_url: "https://linkedin.com/in/bo" },
      ],
    },
  );
  expect(input.people).toEqual([{ name: "Ada", linkedin_url: "https://www.linkedin.com/in/ada/" }]);
  expect(notShortlisted).toEqual(["Bo"]);
  expect(findMany).toHaveBeenCalledWith({
    where: {
      candidateKey: { in: ["linkedin:/in/ada", "linkedin:/in/bo"] },
      shortlisted: true,
      role: { spaceId: "space", userId: "user" },
    },
    select: { candidateKey: true },
  });
});
