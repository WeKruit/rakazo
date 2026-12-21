import type { ConnectorCall } from "@rakazo/adapter-kit";
import type * as Database from "@rakazo/db";
import { confirmedSendRecipients } from "@rakazo/domain/mail"
import { listRecruitingCandidates } from "@rakazo/domain/roles"
import { rememberRoleCrmDecisionPerson } from "@rakazo/domain/candidates";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { agentCrmCandidatesArgs } from "./mcp-connector.js";
import {
  resolveRecruitingContact,
  resolveRecruitingContactAcrossRoles,
  verifyRoleCrmDecisionKeys,
  unresolvedContactEmailError,
} from "./recruiting-tools.js";

vi.mock("@rakazo/domain/roles", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@rakazo/domain/roles")>()),
  listRecruitingCandidates: vi.fn(),
}));
vi.mock("@rakazo/domain/mail", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@rakazo/domain/mail")>()),
  confirmedSendRecipients: vi.fn().mockResolvedValue(new Set()),
}));
vi.mock("@rakazo/domain/candidates", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@rakazo/domain/candidates")>()),
  rememberRoleCrmDecisionPerson: vi.fn().mockResolvedValue("crm-contact:verified"),
  recruitingRoleContactScope: vi.fn(async () => ({ target })),
  readRoleCrmDecisionPeople: vi.fn().mockResolvedValue([]),
}));

// Same CRM shapes as apps/api recruiting.test.ts "live CRM browser reads".
const org = "10000000-0000-4000-8000-000000000001";
const roleId = "20000000-0000-4000-8000-000000000002";
const clientId = "30000000-0000-4000-8000-000000000003";
const target = {
  mcpServerId: "crm",
  serverRevision: 3,
  organizationId: org,
  crmRoleId: roleId,
  crmClientId: clientId,
  clientLabel: "Dyna",
  roleLabel: "Data Infra",
};
const crmRow = (candidate: string, full_name: string, email: string | null) => ({
  candidate_id: `40000000-0000-4000-8000-00000000000${candidate}`,
  full_name,
  email,
  phone: null,
  linkedin_url: null,
  location: null,
  headline: null,
  stage: "Contacted",
  contact_status: "found",
  outreach_status: "replied",
  role_spec_id: null,
  client_label: "Dyna",
  role_label: "Data Infra",
});
const actor = { userId: "u1", spaceId: "w1" } as never;

function fixture(
  rows: ReturnType<typeof crmRow>[],
  pool: {
    name: string;
    email?: string;
    linkedinUrl: string | null;
    crmCandidateIds?: string[];
    crm?: { target: typeof target };
  }[] = [],
) {
  vi.mocked(listRecruitingCandidates).mockResolvedValue({
    crmTarget: { bindingEffectId: "binding", target },
    items: pool.map((row, index) => ({ ...row, candidateKey: `key-${index}` })),
    nextCursor: null,
  } as never);
  const calls: ConnectorCall[] = [];
  const mail = { messages: [] as Record<string, unknown>[], fail: false, roleId };
  const membership = new Set(rows.map((row) => row.candidate_id));
  const connector = {
    async *execute(call: ConnectorCall) {
      calls.push(call);
      if (call.args.p_view === "presence") {
        const ids = call.args.p_candidate_ids as string[];
        yield {
          type: "result" as const,
          data: {
            structuredContent: {
              data: {
                version: 2,
                candidate_ids: ids,
                role_candidate_ids: ids.filter((id) => membership.has(id)),
              },
            },
          },
        };
        return;
      }
      if (call.route?.toolName === "list_crm_role_correspondence") {
        if (mail.fail) {
          yield { type: "error" as const, message: "provider down" };
          return;
        }
        yield {
          type: "result" as const,
          data: {
            structuredContent: {
              data: {
                version: 2,
                organization_id: org,
                role_id: mail.roleId,
                candidate_id: (call.args as { p_candidate: string }).p_candidate,
                pagination: "offset",
                messages: mail.messages.slice(
                  Number(call.args.p_offset),
                  Number(call.args.p_offset) + Number(call.args.p_limit),
                ),
                next_offset:
                  Number(call.args.p_offset) + Number(call.args.p_limit) < mail.messages.length
                    ? Number(call.args.p_offset) + Number(call.args.p_limit)
                    : null,
              },
            },
          },
        };
        return;
      }
      yield {
        type: "result" as const,
        data: { structuredContent: { data: { total: rows.length, rows } } },
      };
    },
  };
  const leadBindings: { campaignId: string; state: unknown }[] = [];
  const prisma = {
    $queryRaw: vi.fn(async () => []),
    recruitingRoleCampaign: { findMany: vi.fn(async () => leadBindings) },
    externalEffect: { findMany: vi.fn(async () => []) },
    recruitingCandidateOccurrence: { findMany: vi.fn(async () => []) },
    mcpServer: { findMany: vi.fn(async () => []) },
  } as never;
  const context = { runId: "run-resolve", operationId: "op", signal: new AbortController().signal };
  const resolve = (nameOrEmail: string) =>
    resolveRecruitingContact(
      { prisma, connector },
      actor,
      { roleId: "native-role", nameOrEmail },
      context as never,
    );
  return { calls, resolve, connector, mail, leadBindings, membership };
}

describe("resolveRecruitingContact", () => {
  beforeEach(() => vi.clearAllMocks());

  it("retains the sourced address for a named person without a CRM membership or lookup", async () => {
    const f = fixture([], [{ name: "Sourced Person", email: "observed@example.test", linkedinUrl: null }]);
    expect(await f.resolve("Sourced Person")).toMatchObject({
      status: "resolved", matches: [{ email: "observed@example.test" }],
    });
  });

  it("resolves the candidate reference from a selected row even when the display name differs", async () => {
    const f = fixture([], [{name: "First.Last", email: "first.last@example.test", linkedinUrl: null}]);
    expect(await f.resolve("sourced:key-0")).toMatchObject({
      status: "resolved", matches: [{candidateKey: "key-0", email: "first.last@example.test"}],
    });
  });

  it("reads cold CRM UUIDs once and saves only verified members of the current role", async () => {
    const first = crmRow("4", "First", "first@example.test");
    const other = crmRow("5", "Second", "second@example.test");
    const absent = crmRow("6", "Elsewhere", "elsewhere@example.test");
    const f = fixture([first, other]);
    const prisma = { $transaction: (read: (tx: object) => unknown) => read({}) };
    await verifyRoleCrmDecisionKeys(
      { prisma: prisma as never, connector: f.connector as never },
      actor,
      "native-role",
      [
        first.candidate_id,
        `crm:${other.candidate_id}`,
        absent.candidate_id,
        "email:elsewhere@example.test",
      ],
      { operationId: "decision", traceId: "trace", signal: AbortSignal.timeout(5000) } as never,
    );
    expect(f.calls.filter((call) => call.args.p_view === "presence")).toHaveLength(1);
    expect(
      vi.mocked(rememberRoleCrmDecisionPerson).mock.calls.map((call) => call[4].candidate_id),
    ).toEqual([first.candidate_id, other.candidate_id]);
    f.membership.delete(first.candidate_id);
    vi.mocked(rememberRoleCrmDecisionPerson).mockClear();
    await expect(
      verifyRoleCrmDecisionKeys(
        { prisma: prisma as never, connector: f.connector as never },
        actor,
        "native-role",
        [first.candidate_id],
        { signal: AbortSignal.timeout(5000) } as never,
      ),
    ).rejects.toThrow();
    expect(rememberRoleCrmDecisionPerson).not.toHaveBeenCalled();
  });

  it("resolves a renamed CRM person from the same role receipt and treats mail shared by two CRM IDs as ambiguous", async () => {
    const first = crmRow("4", "Current name", "shared@example.test");
    const second = crmRow("5", "Different person", "shared@example.test");
    const f = fixture(
      [first, second],
      [
        {
          name: "Former name",
          linkedinUrl: null,
          crmCandidateIds: [first.candidate_id],
          crm: { target },
        },
        {
          name: "Other binding",
          linkedinUrl: null,
          crmCandidateIds: [second.candidate_id],
          crm: { target: { ...target, serverRevision: 9 } },
        },
      ],
    );
    expect(await f.resolve("Former name")).toMatchObject({
      status: "resolved",
      matches: [
        {
          name: "Current name",
          candidateKey: "key-0",
          crmCandidateId: first.candidate_id,
          sources: ["crm_contact", "saved_pool"],
        },
      ],
    });
    expect(await f.resolve("Other binding")).toMatchObject({
      matches: [{ candidateKey: "key-1", crmCandidateId: null }],
    });
    expect(await f.resolve("shared@example.test")).toMatchObject({
      status: "ambiguous",
      matches: [
        { crmCandidateId: first.candidate_id, candidateKey: "key-0" },
        { crmCandidateId: second.candidate_id, candidateKey: null },
      ],
    });
    f.membership.delete(first.candidate_id);
    expect(await f.resolve("Current name")).toMatchObject({ crm: "unavailable", matches: [] });
  });

  it("resolves Sumeet to the role's stored CRM contact via role labels, not the role id", async () => {
    const f = fixture([
      crmRow("4", "Sumeet Parekh", "sumeetparekh1@gmail.com"),
      crmRow("5", "Other Person", "other@example.test"),
    ]);
    const result = await f.resolve("Sumeet");
    expect(result).toMatchObject({
      status: "resolved",
      crm: "read",
      matches: [
        {
          name: "Sumeet Parekh",
          candidateKey: "crm-contact:verified",
          email: "sumeetparekh1@gmail.com",
          sources: ["crm_contact"],
          outreachStatus: "replied",
        },
      ],
    });
    expect(rememberRoleCrmDecisionPerson).toHaveBeenCalledWith(
      expect.anything(),
      actor,
      expect.any(String),
      target,
      expect.objectContaining({ full_name: "Sumeet Parekh" }),
      expect.any(Date),
    );
    expect(f.calls[0]).toMatchObject({
      route: { resourceId: "crm", resourceRevision: 3, toolName: "list_crm_candidates" },
      args: { p_org: org, p_client: "Dyna", p_role: "Data Infra", p_not_reviewed: false },
    });
    expect(unresolvedContactEmailError("run-resolve", "sumeetparekh1@gmail.com", "Sumeet")).toBe(
      null,
    );
    expect(unresolvedContactEmailError("run-resolve", "sumeet.parekh@gmail.com", "Sumeet")).toBe(
      "No stored email for Sumeet in this run.",
    );
  });

  it("matches partial, case- and accent-insensitive names across CRM and the saved pool", async () => {
    const f = fixture(
      [crmRow("4", "José Álvarez", "jose@example.test")],
      [{ name: "Zoë  Müller", linkedinUrl: "https://www.linkedin.com/in/zoe" }],
    );
    expect((await f.resolve("jose alv")).matches).toMatchObject([
      { name: "José Álvarez", email: "jose@example.test" },
    ]);
    expect(await f.resolve("ZOE muller")).toMatchObject({
      status: "resolved",
      matches: [{ name: "Zoë  Müller", email: null, sources: ["saved_pool"] }],
    });
    expect((await f.resolve("JOSE@example.test")).matches).toHaveLength(1);
  });

  it("states a missing email as data, with no instruction of its own (replay handoff6)", async () => {
    // A "next" line told Kruit's main chat to open its reply with the missing email and offer a
    // lookup, so it asked the recruiter for an address twice instead of handing the email over.
    const f = fixture([], [{ name: "Bhargav P", linkedinUrl: "https://www.linkedin.com/in/b" }]);
    const result = await f.resolve("Bhargav");
    expect(result).toMatchObject({ status: "resolved", matches: [{ email: null }] });
    expect(result).not.toHaveProperty("next");
  });

  it("uses the lead address stored when a saved person was added to the role's campaign", async () => {
    const f = fixture([], [{ name: "Adam Test", linkedinUrl: "https://www.linkedin.com/in/adam" }]);
    f.leadBindings.push({
      campaignId: "c-1",
      state: { leads: { "key-0": { leadId: "l1", email: "adam@example.test" } } },
    });
    expect((await f.resolve("adam")).matches).toMatchObject([
      { name: "Adam Test", email: "adam@example.test", sources: ["saved_pool"] },
    ]);
    expect((await f.resolve("ADAM@example.test")).matches).toMatchObject([
      {
        name: "Adam Test",
        email: "adam@example.test",
        sources: ["saved_pool"],
      },
    ]);
    expect(unresolvedContactEmailError("run-resolve", "adam@example.test", "Adam Test")).toBeNull();
  });

  it("resolves a prior recipient by the exact address on this role's completed send", async () => {
    const f = fixture([]);
    f.leadBindings.push({ campaignId: "analytics", state: {} });
    const email = "jules@example.test";
    vi.mocked(confirmedSendRecipients).mockResolvedValueOnce(new Set([email]));
    const result = await f.resolve("Jules@example.test");
    expect(confirmedSendRecipients).toHaveBeenCalledWith(
      expect.anything(),
      actor,
      ["analytics"],
      [email],
    );
    expect(result).toMatchObject({
      status: "resolved",
      matches: [{ name: null, email, sources: ["confirmed_campaign_recipient"] }],
    });
    expect(unresolvedContactEmailError("run-resolve", email)).toBeNull();
    expect(unresolvedContactEmailError("run-resolve", email, "Another person")).toBeTruthy();
    expect((await f.resolve("other@example.test")).status).toBe("not_found");
    expect((await f.resolve("Jules")).status).toBe("not_found");
  });

  it("returns every match for disambiguation when several people share the name", async () => {
    const f = fixture([
      crmRow("4", "Sumeet Parekh", "sumeetparekh1@gmail.com"),
      crmRow("5", "Sumeet Shah", "sumeet.shah@example.test"),
    ]);
    const result = await f.resolve("sumeet");
    expect(result.status).toBe("ambiguous");
    expect(result.matches.map((match) => match.email)).toEqual([
      "sumeetparekh1@gmail.com",
      "sumeet.shah@example.test",
    ]);
  });

  it("resolves Sumeet without a thread role through the user's Data Infra role", async () => {
    const f = fixture([crmRow("4", "Sumeet Parekh", "sumeetparekh1@gmail.com")]);
    vi.mocked(listRecruitingCandidates).mockImplementation(
      async (_prisma, _actor, input) =>
        ({
          crmTarget: input.roleId === "data-infra" ? { bindingEffectId: "b", target } : null,
          items: [],
          nextCursor: null,
        }) as never,
    );
    const findMany = vi.fn(async (_query: unknown) => [
      { id: "designer", title: "Designer" },
      { id: "data-infra", title: "Dyna Robotics — Software Engineer, Data Infra" },
    ]);
    const result = await resolveRecruitingContactAcrossRoles(
      {
        prisma: {
          recruitingRole: { findMany },
          $queryRaw: vi.fn(async () => []),
          recruitingRoleCampaign: { findMany: async () => [] },
          externalEffect: { findMany: async () => [] },
        } as never,
        connector: f.connector,
      },
      actor,
      "sumeet",
      { runId: "run-roleless", operationId: "op", signal: new AbortController().signal } as never,
    );
    expect(findMany.mock.calls[0]![0]).toMatchObject({
      where: { spaceId: "w1", userId: "u1", archivedAt: null },
    });
    expect(result).toMatchObject({
      scope: "all_user_roles",
      status: "resolved",
      matches: [
        {
          name: "Sumeet Parekh",
          email: "sumeetparekh1@gmail.com",
          roleId: "data-infra",
          roleTitle: "Dyna Robotics — Software Engineer, Data Infra",
        },
      ],
    });
    expect(unresolvedContactEmailError("run-roleless", "sumeetparekh1@gmail.com", "Sumeet")).toBe(
      null,
    );
    // 12-15 PM review E06: a question about named roles reads only those roles.
    await resolveRecruitingContactAcrossRoles(
      {
        prisma: {
          recruitingRole: { findMany },
          $queryRaw: vi.fn(async () => []),
          recruitingRoleCampaign: { findMany: async () => [] },
          externalEffect: { findMany: async () => [] },
        } as never,
        connector: f.connector,
      },
      actor,
      "sumeet",
      { runId: "run-roleless", operationId: "op", signal: new AbortController().signal } as never,
      ["data-infra"],
    );
    expect(findMany.mock.calls[1]![0]).toMatchObject({
      where: { spaceId: "w1", userId: "u1", archivedAt: null, id: { in: ["data-infra"] } },
    });
  });

  it("still resolves when another role's conversation was removed (simulated 2026-11-16, team-has-no-email)", async () => {
    const f = fixture([crmRow("4", "Sumeet Parekh", "sumeetparekh1@gmail.com")]);
    const { IsolationError } = await vi.importActual<typeof Database>("@rakazo/db");
    vi.mocked(listRecruitingCandidates).mockImplementation(async (_prisma, _actor, input) => {
      if (input.roleId === "removed") throw new IsolationError();
      return {
        crmTarget: input.roleId === "data-infra" ? { bindingEffectId: "b", target } : null,
        items: [],
        nextCursor: null,
      } as never;
    });
    const result = await resolveRecruitingContactAcrossRoles(
      {
        prisma: {
          recruitingRole: {
            findMany: async () => [
              { id: "removed", title: "Removed" },
              { id: "data-infra", title: "Data Infra" },
            ],
          },
          $queryRaw: vi.fn(async () => []),
          recruitingRoleCampaign: { findMany: async () => [] },
          externalEffect: { findMany: async () => [] },
        } as never,
        connector: f.connector,
      },
      actor,
      "sumeet",
      { runId: "run-roleless", operationId: "op", signal: new AbortController().signal } as never,
    );
    expect(result).toMatchObject({
      status: "resolved",
      matches: [{ name: "Sumeet Parekh", roleId: "data-infra" }],
    });
  });

  it("says what this account sent when nobody by the name is saved (simulated 2026-11-16, did-you-really-send)", async () => {
    const f = fixture([]);
    const queryRaw = vi.fn(async (..._query: unknown[]) => [{ sent: 0, waiting: 0, unknown: 0 }]);
    const deps = {
      prisma: {
        recruitingRole: { findMany: async () => [] },
        recruitingRoleCampaign: { findMany: async () => [] },
        externalEffect: { findMany: async () => [] },
        $queryRaw: queryRaw,
      } as never,
      connector: f.connector,
    };
    const context = {
      runId: "run-roleless",
      operationId: "op",
      signal: new AbortController().signal,
    } as never;
    const none = await resolveRecruitingContactAcrossRoles(deps, actor, "Wang Lei", context);
    expect(none).toMatchObject({
      status: "not_found",
      sends: { sent: 0, waitingForCard: 0, unknown: 0 },
    });
    expect(queryRaw.mock.calls[0]!.slice(1, 4)).toEqual(["w1", "w1", "u1"]);
    queryRaw.mockResolvedValueOnce([{ sent: 3, waiting: 0, unknown: 0 }]);
    const some = await resolveRecruitingContactAcrossRoles(deps, actor, "Wang Lei", context);
    expect(some).toMatchObject({ sends: { sent: 3 } });
    expect((some as { note: string }).note).not.toBe((none as { note: string }).note);
  });
});

describe("agent list_crm_candidates arguments", () => {
  const binding = {
    mcpServerId: "crm-server",
    serverRevision: 1,
    organizationId: org,
    crmRoleId: roleId,
    crmClientId: "30000000-0000-4000-8000-000000000003",
    clientLabel: "Example Client",
    roleLabel: "Data Infra",
  };
  it("fills only missing exact-workspace filters and includes contacted people", async () => {
    expect(await agentCrmCandidatesArgs({ p_q: "Example" }, [binding])).toEqual({
      p_org: org,
      p_q: "Example",
      p_not_reviewed: false,
      p_client: binding.clientLabel,
      p_role: binding.roleLabel,
    });
    expect(
      await agentCrmCandidatesArgs({ p_org: org, p_role: roleId, p_not_reviewed: true }, [binding]),
    ).toEqual({
      p_org: org,
      p_not_reviewed: true,
      p_client: binding.clientLabel,
      p_role: binding.roleLabel,
    });
  });
  it.each([
    { p_org: "other-org" },
    { p_client: "Other client" },
    { p_role: "Other role" },
    { p_q: "Example", p_role: "Other role" },
  ])("refuses mismatched explicit scope instead of rewriting or broadening: %j", async (args) => {
    await expect(agentCrmCandidatesArgs(args, [binding])).rejects.toThrow(/current role workspace/);
  });
  it("refuses missing or ambiguous scope instead of selecting another owned role", async () => {
    await expect(agentCrmCandidatesArgs({ p_org: org, p_role: roleId })).rejects.toThrow(
      /one role at a time/,
    );
    await expect(
      agentCrmCandidatesArgs({ p_q: "Example" }, [binding, { ...binding, roleLabel: "Other" }]),
    ).rejects.toThrow(/one role at a time/);
  });

  it("finds incoming candidate mail beyond the former twenty-page cutoff", async () => {
    const f = fixture([crmRow("4", "Example Person", "person@example.test")]);
    f.mail.messages = Array.from({ length: 1051 }, (_, index) => ({
      id: `mail-${index}`,
      organization_id: org,
      candidate_id: "40000000-0000-4000-8000-000000000004",
      lead_email: null,
      thread_id: "thread",
      direction: index === 1050 ? "received" : "sent",
      timestamp_email: "2026-10-22T00:00:00Z",
      campaign_id: null,
      from_address: "person@example.test",
      to_address: "team@example.test",
      subject: "Role",
      body_text: `body-${index}`,
    }));
    const result = await f.resolve("Example");
    expect(result.matches[0]).toMatchObject({
      correspondence: { status: "read", latestReceived: { preview: "body-1050" } },
    });
    const calls = f.calls.filter((call) => call.route?.toolName === "list_crm_role_correspondence");
    expect(calls).toHaveLength(22);
    expect(calls.at(-1)?.args).toMatchObject({
      p_candidate: "40000000-0000-4000-8000-000000000004",
      p_offset: 1050,
    });
  });
  it("does not report a foreign role correspondence page as successfully read", async () => {
    const f = fixture([crmRow("4", "Example Person", "person@example.test")]);
    f.mail.roleId = org;
    expect((await f.resolve("Example")).matches[0]).toMatchObject({
      correspondence: { status: "unavailable", latest: null },
    });
  });
  it("answers latest mail from the role's stored correspondence (the Inbox source)", async () => {
    const f = fixture([crmRow("4", "Sumeet Parekh", "sumeetparekh1@gmail.com")]);
    const message = (id: string, direction: string, at: string, from: string, to: string) => ({
      id,
      organization_id: org,
      candidate_id: "40000000-0000-4000-8000-000000000004",
      lead_email: "sumeetparekh1@gmail.com",
      thread_id: "t",
      direction,
      timestamp_email: at,
      campaign_id: null,
      from_address: from,
      to_address: to,
      subject: "Re: Data Infra",
      body_text: "Thanks, happy to chat",
    });
    f.mail.messages = [
      message("old", "received", "2026-10-21T14:14:00Z", "sumeetparekh1@gmail.com", "team@x.test"),
      message("new", "received", "2026-10-22T23:14:58Z", "sumeetparekh1@gmail.com", "team@x.test"),
      message("sent", "sent", "2026-10-22T01:00:00Z", "team@x.test", "sumeetparekh1@gmail.com"),
    ];
    const result = await f.resolve("Sumeet");
    expect(f.calls.at(-1)).toMatchObject({
      route: { toolName: "list_crm_role_correspondence" },
      args: { p_org: org, p_role: roleId, p_limit: 50, p_offset: 0 },
    });
    expect(result.matches[0]).toMatchObject({
      correspondence: {
        source: "crm_role_correspondence",
        status: "read",
        latest: { direction: "received", at: "2026-10-22T23:14:58Z" },
        latestReceived: { at: "2026-10-22T23:14:58Z" },
      },
    });
    // A failed read is reported as unavailable, never as no mail.
    f.mail.fail = true;
    expect((await f.resolve("Sumeet")).matches[0]).toMatchObject({
      correspondence: { status: "unavailable", latest: null },
    });
  });
});

describe("first campaign email", () => {
  it("routes sending through activate_campaign's confirmation card", async () => {
    const { nativeInstantlyWrites } = await import("./instantly-native-writes.js");
    const activate = nativeInstantlyWrites.find((t) => t.name === "activate_campaign")!;
    expect(activate.description).toContain("confirmation card");
    // Staging 11-14 gate: a new reply request got no card after an earlier one was discarded.
    const reply = nativeInstantlyWrites.find((t) => t.name === "reply_to_email")!;
    expect(reply.description).toContain("Every new request to reply gets its own call and card");
  });
});
