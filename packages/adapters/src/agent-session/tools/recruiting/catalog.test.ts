import type { JsonValue } from "@earendil-works/pi-agent-core";
import { boundDirectApprovalRequest, GMAIL_MCP_ENDPOINT } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import {
  admitRecruitingCrmImport,
  bindRecruitingSchedulingOperation,
  claimRecruitingCrmImport,
  IsolationError,
  loadVerifiedRecruitingSchedulingPlan,
  prepareRecruitingSchedulingPlan,
  recordRecruitingInterviewOutcome,
  resolveRecruitingCrmImport,
  recordOpeningRequest,
  roleRequestProgress,
  roleSearchRequirementsSnapshot,
} from "@rakazo/db";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { calendarEvidenceHash } from "../../../calendar-approval.js";
import { executeRecruitingRoleTool } from "../../../recruiting-tools.js";
import type {
  ActionToolDefinition,
  EffectLedger,
  SendToolDefinition,
  ToolCall,
  ToolScope,
} from "../contract.js";
import { effectKey } from "../effects.js";
import { recruitingCatalog } from "./catalog.js";
import { schedulingTool } from "./scheduling.js";
import { roleTool } from "./role.js";
import { readDefinition } from "../connector/catalog.js";
import type { ConnectorCatalogDeps } from "../connector/catalog.js";
import { PLATFORM_PEOPLE_SEARCH_ENDPOINT } from "../../../recruiting/search/people-search-runs.js";
import { startOpeningSearchAfterSave } from "../../../recruiting/search/opening-search.js";
import { gmailReplyHeaders } from "../../../gmail-message.js";
import { withEffect } from "./effects.js";
import { BOUND_REQUEST_MARKER } from "./sends.js";

vi.mock("../../../recruiting-tools.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../recruiting-tools.js")>()),
  executeRecruitingRoleTool: vi.fn(),
}));
vi.mock("../../../recruiting-scheduling.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../recruiting-scheduling.js")>()),
  schedulingPlanHash: () => "a".repeat(64),
  assertSchedulingCall: vi.fn(),
}));
vi.mock("@rakazo/db", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@rakazo/db")>()),
  roleRequestProgress: vi.fn(),
  roleSearchRequirementsSnapshot: vi.fn(),
  fillRecruitingRoleArgs: vi.fn(async (_prisma, _actor, _thread, args) => args),
  loadVerifiedRecruitingSchedulingPlan: vi.fn(),
  prepareRecruitingSchedulingPlan: vi.fn(),
  bindRecruitingSchedulingOperation: vi.fn(),
  resolveRecruitingCrmImport: vi.fn(),
  admitRecruitingCrmImport: vi.fn(),
  claimRecruitingCrmImport: vi.fn(),
  recordRecruitingInterviewOutcome: vi.fn(async () => ({ outcome: "advance", round: 2 })),
}));

const scope: ToolScope = {
  spaceId: "space",
  userId: "user",
  botId: "bot",
  threadId: "thread",
  sessionId: "session",
  roleId: "role",
  hideVendors: true,
};

function callWith(effects: EffectLedger): ToolCall {
  return {
    scope,
    invocationId: "inv-1",
    operationId: "run-1",
    signal: new AbortController().signal,
    progress: () => undefined,
    memo: { getMemo: async () => undefined, setMemo: async () => undefined },
    services: {
      effects,
      confirmation: {
        parameter: {},
        split: (args) => ({ args }),
        decide: vi.fn(),
      },
    },
  };
}

function ledger(duplicate?: { status: string; result: JsonValue }): EffectLedger {
  return {
    claim: vi.fn(async () => ({ effectId: "effect-1", ...(duplicate ? { duplicate } : {}) })),
    complete: vi.fn(async () => undefined),
  };
}

/** The effect rows an atomic write takes before its service runs. */
function effectRows() {
  const taken: string[] = [];
  return {
    taken,
    store: {
      externalEffect: {
        updateMany: vi.fn(async ({ where }: { where: { id: string; status: string } }) => {
          if (where.status === "intended") taken.push(where.id);
          return { count: 1 };
        }),
      },
    } as never,
  };
}

describe("withEffect", () => {
  it("takes a fresh atomic write's row before its service runs, as the services require", async () => {
    const effects = ledger();
    const rows = effectRows();
    const work = vi.fn(async () => {
      expect(rows.taken).toEqual(["effect-1"]);
      return { saved: true };
    });
    await withEffect(callWith(effects), "recruiting_role", {}, work, { atomic: rows.store });
    expect(work).toHaveBeenCalled();
    expect(effects.complete).not.toHaveBeenCalled();
  });

  it("records a new write under the call's invocation id and completes it with its result", async () => {
    const effects = ledger();
    const work = vi.fn(async () => ({ saved: true }));
    await expect(
      withEffect(callWith(effects), "recruiting_notes", { a: 1 }, work),
    ).resolves.toEqual({ saved: true });
    expect(effects.claim).toHaveBeenCalledWith(
      expect.objectContaining({
        runId: "run-1",
        kind: "recruiting_notes",
        idempotencyKey: effectKey("inv-1"),
      }),
    );
    expect(effects.complete).toHaveBeenCalledWith("effect-1", "succeeded", { saved: true });
  });

  it("returns a completed duplicate's stored result without running again", async () => {
    const effects = ledger({ status: "completed", result: { saved: "before" } });
    const work = vi.fn();
    await expect(withEffect(callWith(effects), "recruiting_notes", {}, work)).resolves.toEqual({
      saved: "before",
    });
    expect(work).not.toHaveBeenCalled();
  });

  it("runs an atomic write again over a row a crash left executing, and leaves completion to it", async () => {
    const effects = ledger({ status: "executing", result: null });
    const work = vi.fn(async () => ({ saved: true }));
    const rows = effectRows();
    await withEffect(callWith(effects), "recruiting_role", {}, work, { atomic: rows.store });
    expect(rows.taken).toEqual([]);
    expect(work).toHaveBeenCalledWith({ effectId: "effect-1", request: {} });
    expect(effects.complete).not.toHaveBeenCalled();
  });

  it("marks a refused atomic write failed, since its records rolled back with it", async () => {
    const effects = ledger();
    await expect(
      withEffect(
        callWith(effects),
        "recruiting_role",
        {},
        async () => {
          throw new Error("Revision 3 is no longer current.");
        },
        { atomic: effectRows().store },
      ),
    ).rejects.toThrow("Revision 3");
    expect(effects.complete).toHaveBeenCalledWith("effect-1", "failed", {
      error: "Revision 3 is no longer current.",
    });
  });

  it("never runs a plain write again whose earlier outcome is unknown", async () => {
    const effects = ledger({ status: "executing", result: null });
    const work = vi.fn();
    await expect(withEffect(callWith(effects), "recruiting_notes", {}, work)).rejects.toThrow(
      "unknown outcome",
    );
    expect(work).not.toHaveBeenCalled();
  });

  it("marks a failed write failed and passes the failure on", async () => {
    const effects = ledger();
    await expect(
      withEffect(callWith(effects), "recruiting_notes", {}, async () => {
        throw new Error("No such note.");
      }),
    ).rejects.toThrow("No such note.");
    expect(effects.complete).toHaveBeenCalledWith("effect-1", "failed", { error: "No such note." });
  });
});

function prismaWith(bot: {
  name: string;
  spawnKey: string | null;
  disabledBuiltinTools: string[];
}) {
  return {
    bot: { findFirst: vi.fn(async () => bot) },
    thread: { findFirst: vi.fn(async () => ({ groupId: null })) },
    // An owner's own bot: every recruiting tool is offered.
    deploymentSettings: { findUnique: vi.fn(async () => ({ ownerUserId: "user" })) },
  } as unknown as PrismaClient;
}

describe("recruitingCatalog", () => {
  it("offers every recruiting tool, under its stored name", async () => {
    const catalog = recruitingCatalog({
      prisma: prismaWith({ name: "Helper", spawnKey: null, disabledBuiltinTools: [] }),
      events: {} as never,
    });
    const names = (await catalog.load(scope, [])).map((definition) => definition.name).sort();
    expect(names).toEqual([
      "recruiting_account_spending",
      "recruiting_candidates",
      "recruiting_crm_import",
      "recruiting_crm_target",
      "recruiting_export_people",
      "recruiting_feedback",
      "recruiting_notes",
      "recruiting_profiles",
      "recruiting_reminders",
      "recruiting_research",
      "recruiting_role",
      "recruiting_scheduling",
      "recruiting_sending_address",
      "recruiting_shortlist",
    ]);
  });

  it("reads the authenticated account's monthly totals only on demand", async () => {
    const prisma = prismaWith({ name: "Helper", spawnKey: null, disabledBuiltinTools: [] });
    const readAccountSpend = vi.fn<NonNullable<import("./turn.js").RecruitingToolDeps["readAccountSpend"]>>()
      .mockResolvedValueOnce({ spentUsd: 0.32, capUsd: 200, reached: false })
      .mockResolvedValueOnce(null)
      .mockRejectedValueOnce(Error("ledger unavailable"));
    const catalog = recruitingCatalog({ prisma, events: {} as never, readAccountSpend });
    const tool = (await catalog.load(scope, [])).find(
      (item) => item.name === "recruiting_account_spending",
    );
    expect(readAccountSpend).not.toHaveBeenCalled();
    if (tool?.effect !== "read") throw Error("missing account spending read");
    const result = await tool.run({}, callWith(ledger()));
    expect(result).toMatchObject({
      scope: "account",
      period: "calendar_month_utc",
      currency: "USD",
      monthly: { capUsd: 200, spentUsd: 0.32, remainingUsd: 199.68, resetsAt: expect.any(String) },
    });
    expect(readAccountSpend).toHaveBeenCalledWith("user", expect.any(Date));
    await expect(tool.run({}, callWith(ledger()))).resolves.toMatchObject({ monthly: null });
    await expect(tool.run({}, callWith(ledger()))).rejects.toThrow("ledger unavailable");
  });

  it("leaves out the tools a bot's owner turned off", async () => {
    const catalog = recruitingCatalog({
      prisma: prismaWith({
        name: "Helper",
        spawnKey: null,
        disabledBuiltinTools: ["recruiting_notes"],
      }),
      events: {} as never,
    });
    const names = (await catalog.load(scope, [])).map((definition) => definition.name);
    expect(names).not.toContain("recruiting_notes");
    expect(names).toContain("recruiting_role");
  });

  it("keeps the effect class each tool had in the executor", async () => {
    const catalog = recruitingCatalog({
      prisma: prismaWith({ name: "Helper", spawnKey: null, disabledBuiltinTools: [] }),
      events: {} as never,
    });
    const definitions = await catalog.load(scope, []);
    // Only booking or confirming an interview reaches a person outside the product (P17).
    expect(
      definitions.filter((definition) => definition.effect === "send").map((d) => d.name),
    ).toEqual(["recruiting_scheduling"]);
    expect(definitions.every((definition) => definition.family === "recruiting")).toBe(true);
  });
});

function turnPrisma() {
  return {
    externalEffect: { updateMany: vi.fn(async () => ({ count: 1 })) },
    deploymentSettings: { findUnique: vi.fn(async () => ({ ownerUserId: "user" })) },
    bot: {
      findFirst: vi.fn(async () => ({
        name: "Helper",
        spawnKey: null,
        disabledBuiltinTools: [],
      })),
    },
    thread: {
      findFirst: vi.fn(async () => ({
        id: "thread",
        groupId: null,
        activeRecruitingRoleId: null,
      })),
    },
    run: {
      findFirst: vi.fn(async () => ({
        id: "run-1",
        spaceId: "space",
        userId: "user",
        threadId: "thread",
        botId: "bot",
        trigger: "user",
        sourceMessageId: null,
      })),
    },
    recruitingRole: { findFirst: vi.fn(async () => null) },
    message: { findUnique: vi.fn(async () => null), findFirst: vi.fn(async () => null) },
  } as unknown as PrismaClient;
}

describe("recruiting_role", () => {
  it("repeats a save refused over its citations once, under its own effect, without quotes", async () => {
    const saved = { status: "saved", workspace: null, source: null, changed: true };
    vi.mocked(executeRecruitingRoleTool)
      .mockRejectedValueOnce(new IsolationError())
      .mockResolvedValueOnce(saved as never);
    const effects = ledger();
    const role = (
      await recruitingCatalog({
        prisma: turnPrisma(),
        artifacts: {} as never,
        events: {} as never,
      }).load(scope, [])
    ).find((definition) => definition.name === "recruiting_role");
    if (role?.effect !== "internal") throw new Error("no role tool");
    const result = await role.run(
      {
        operation: "update",
        roleId: "role",
        expectedRevision: 1,
        intent: { basis: "direct", quote: "Berlin only" },
        criteria: {
          upsert: [
            { text: "Berlin", sourceRefs: [{ anchor: { kind: "message" }, quote: "Berlin only" }] },
          ],
        },
      },
      callWith(effects),
    );
    expect(result).toEqual(saved);
    expect(vi.mocked(effects.claim).mock.calls.map(([input]) => input.idempotencyKey)).toEqual([
      effectKey("inv-1"),
      effectKey("inv-1:repaired"),
    ]);
    expect(JSON.stringify(vi.mocked(executeRecruitingRoleTool).mock.calls[1]?.[2])).not.toContain(
      '"quote":"Berlin only"}]',
    );
  });
});

describe("recruiting_feedback", () => {
  it("records nothing for a hold or pass the model only inferred", async () => {
    const prisma = turnPrisma();
    const effects = ledger();
    const feedback = (
      await recruitingCatalog({ prisma, events: {} as never }).load(scope, [])
    ).find((definition) => definition.name === "recruiting_feedback");
    if (feedback?.effect !== "internal") throw new Error("no feedback tool");
    const result = await feedback.run(
      {
        target: "candidate",
        operation: "pass",
        roleId: "role",
        expectedRoleRevision: 1,
        candidateKeys: ["linkedin:/in/jane-doe"],
        candidateRevisions: [{ candidateKey: "linkedin:/in/jane-doe", expectedRevision: 1 }],
        sourceRefs: [],
        summary: "Not this one.",
        intent: { basis: "inferred", quote: "hmm" },
      },
      callWith(effects),
    );
    expect(result).toEqual({ status: "needs_clarification" });
    expect(effects.claim).not.toHaveBeenCalled();
  });

  // 12-15 stage: the role kept post-interview answers as notes; the outcome is feedback now.
  it("records an interview outcome on the conversation's role, as the Interview page does", async () => {
    const prisma = turnPrisma();
    vi.mocked(prisma.thread.findFirst).mockResolvedValue({
      id: "thread",
      groupId: null,
      activeRecruitingRoleId: "role",
    } as never);
    const effects = ledger();
    const feedback = await definitionNamed("recruiting_feedback", prisma);
    if (feedback.effect !== "internal") throw new Error("no feedback tool");
    const args = feedback.prepareArguments!({
      target: "interview",
      operation: "record",
      eventId: "event-1",
      outcome: "advance",
      feedback: "Strong on ledgers",
    });
    await expect(feedback.run(args, callWith(effects))).resolves.toEqual({
      outcome: "advance",
      round: 2,
    });
    expect(vi.mocked(recordRecruitingInterviewOutcome)).toHaveBeenCalledWith(
      prisma,
      expect.objectContaining({ spaceId: "space", userId: "user" }),
      { roleId: "role", eventId: "event-1", outcome: "advance", feedback: "Strong on ledgers" },
      { recordedBy: "agent", sourceMessageId: null },
    );
  });
});

async function definitionNamed(name: string, prisma: PrismaClient, send?: never) {
  const definition = (
    await recruitingCatalog({ prisma, events: {} as never }, send ? { send } : {}).load(scope, [])
  ).find((candidate) => candidate.name === name);
  if (!definition) throw new Error(`no ${name}`);
  return definition;
}

describe("recruiting_scheduling", () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: Date.parse("2027-01-11T18:00:00Z"), toFake: ["Date"] });
    vi.mocked(bindRecruitingSchedulingOperation).mockClear();
  });
  afterEach(() => vi.useRealTimers());
  const plan = {
    id: "plan-1",
    calendar: { provider: "google_calendar", sourceId: "cal", sourceRevision: 1, start: "x" },
    candidate: { name: "Jane", email: "jane@example.com" },
    interviewer: { name: "Sam" },
    bookingEffectId: null,
  };
  const interval = { startTime: "2027-01-14T18:30:00Z", endTime: "2027-01-14T19:00:00Z" };
  const request = boundDirectApprovalRequest(
    { connectorId: "mcp", resourceId: "cal", resourceRevision: 1, toolName: "create_event" },
    { summary: "Interview", ...interval },
    BOUND_REQUEST_MARKER,
  );

  it("returns the native invitation approval for the prepared plan without sending", async () => {
    vi.mocked(prepareRecruitingSchedulingPlan).mockResolvedValueOnce(plan as never);
    const prisma = Object.assign(turnPrisma(), {
      mcpServer: { findFirst: vi.fn(async () => ({ id: "cal", revision: 1 })) },
    });
    const send = vi.fn();
    const scheduling = (await definitionNamed("recruiting_scheduling", prisma, send as never)) as SendToolDefinition;
    const args = { operation: "prepare", mailSourceId: "gmail", emailId: "original",
      start: "2026-12-03T14:30:00-06:00", lengthInMinutes: 30,
      candidate: { name: "Alder", email: "alder@example.test", timeZone: "America/Chicago" },
      interviewer: { name: "Sam", email: "sam@example.test", timeZone: "UTC" },
      interviewerIsOrganizer: false };
    await expect(scheduling.run!(args, callWith(ledger()))).resolves.toMatchObject({
      invitationApproval: { operation: "book", planId: plan.id },
    });
    expect(scheduling.confirms?.({ operation: "book", planId: plan.id })).toBe(true);
    expect(send).not.toHaveBeenCalled();
  });

  it("asks for a card only to book or confirm, and claims only cards with plan evidence", async () => {
    const scheduling = (await definitionNamed(
      "recruiting_scheduling",
      turnPrisma(),
    )) as SendToolDefinition;
    expect(scheduling.confirms?.({ operation: "read" })).toBe(false);
    expect(scheduling.confirms?.({ operation: "prepare" })).toBe(false);
    expect(scheduling.confirms?.({ operation: "book", planId: "plan-1" })).toBe(true);
    expect(scheduling.confirms?.({ operation: "confirm", planId: "plan-1" })).toBe(true);
    expect(
      scheduling.dispatches?.({
        kind: "create_event",
        request: [],
        result: { schedulingApprovalEvidence: {} },
      }),
    ).toBe(true);
    expect(scheduling.dispatches?.({ kind: "create_event", request: [], result: null })).toBe(
      false,
    );
  });

  it("reviews only a reply to the verified original from its sending mailbox", async () => {
    const owner = "owner@example.test",
      thread = "gmail-thread",
      parent = "gmail-original";
    const original = {
      providerMessageId: parent,
      providerThreadId: thread,
      eaccount: owner,
      subject: "Platform interview",
    };
    const booked = {
      ...plan,
      calendar: {
        ...plan.calendar,
        start: "2026-12-08T14:00:00Z",
        end: "2026-12-08T14:30:00Z",
        lengthInMinutes: 30,
      },
      roleTitle: "Platform engineer",
      candidate: { ...plan.candidate, timeZone: "UTC" },
      interviewer: { ...plan.interviewer, email: "sam@example.test", timeZone: "UTC" },
      originalEmail: original,
      mailSourceId: "gmail",
      mailSourceRevision: 1,
      bookingEffectId: "event-booking",
    };
    const prisma = Object.assign(turnPrisma(), {
      mcpServer: { findFirst: vi.fn(async () => ({ id: "gmail", revision: 1 })) },
      botMcpServer: {
        findFirst: vi.fn(async () => ({
          allowedTools: ["send_message"],
          server: { endpoint: GMAIL_MCP_ENDPOINT, revision: 1 },
        })),
      },
    });
    const args = {
      operation: "confirm",
      planId: plan.id,
      subject: "Agent suggestion",
      body: { text: "Your interview is booked." },
    };
    let currentParent = parent,
      currentMailbox = owner;
    const resolveCall = vi.fn(async (call: { tool: string }) => ({
      tool: { name: call.tool },
      call,
    }));
    const execute = vi.fn(async function* () {
      yield {
        type: "result",
        data: {
          ...gmailReplyHeaders(
            {
              id: thread,
              messages: [
                {
                  id: currentParent,
                  threadId: thread,
                  payload: {
                    headers: [
                      { name: "Message-ID", value: "<source@example.test>" },
                      { name: "Subject", value: original.subject },
                    ],
                  },
                },
              ],
            },
            thread,
          ),
          mailbox: currentMailbox,
        },
      };
    });
    const scheduling = schedulingTool({
      prisma,
      events: {} as never,
      connector: { execute, resolveCall } as never,
    });
    const prepare = () => {
      vi.mocked(loadVerifiedRecruitingSchedulingPlan).mockResolvedValueOnce(booked as never);
      return scheduling.prepareSend(args, callWith(ledger()));
    };
    const card = await prepare();
    expect(card).toMatchObject({
      kind: "send_message",
      card: {
        recipients: [booked.candidate.email],
        content: expect.stringContaining("Re: Platform interview"),
      },
      evidence: {
        gmailReplyHeaders: {
          replyThreadId: thread,
          headers: { parentMessageId: parent, inReplyTo: "<source@example.test>", mailbox: owner },
        },
        schedulingApprovalEvidence: { operation: "confirm", bookingEffectId: "event-booking" },
      },
    });
    expect(resolveCall).toHaveBeenCalledWith(
      expect.objectContaining({
        args: {
          to: [booked.candidate.email],
          replyThreadId: thread,
          subject: "Re: Platform interview",
          body: args.body.text,
        },
      }),
      expect.anything(),
    );
    currentParent = "newer-message";
    await expect(prepare()).rejects.toThrow("no longer the current reply");
    currentParent = parent;
    currentMailbox = "other@example.test";
    await expect(prepare()).rejects.toThrow("no longer the current reply");
    expect(resolveCall).toHaveBeenCalledTimes(1);
  });

  it("on a repeated booking reports the verified plan outcome when a completed write omitted guests", async () => {
    vi.mocked(loadVerifiedRecruitingSchedulingPlan).mockResolvedValueOnce({
      ...plan,
      bookingEffectId: "booking",
      bookingStatus: "uncertain",
    } as never);
    const prisma = Object.assign(turnPrisma(), {
      externalEffect: {
        findFirst: vi.fn(async () => ({ id: "booking", runId: "prior", status: "completed" })),
      },
      mcpServer: { findFirst: vi.fn(async () => ({ id: "cal", revision: 1 })) },
    });
    const send = vi.fn();
    const scheduling = (await definitionNamed(
      "recruiting_scheduling",
      prisma,
      send as never,
    )) as SendToolDefinition;
    const result = await scheduling.prepareSend(
      { operation: "book", planId: "plan-1" },
      callWith(ledger()),
    );
    expect(result).toMatchObject({
      settled: { status: "uncertain", automaticRetry: false, effectId: "booking" },
    });
    expect(send).not.toHaveBeenCalled();
  });

  function withEvidence(requestHash: string) {
    const prisma = turnPrisma() as unknown as Record<string, unknown>;
    prisma.botMcpServer = { findFirst: async () => ({ allowAllTools: true, server: { revision: 1 } }) };
    prisma.externalEffect = {
      findFirst: vi.fn(async () => ({
        kind: "create_event",
        result: {
          schedulingApprovalEvidence: {
            kind: "recruiting_scheduling",
            version: 1,
            planId: "plan-1",
            operation: "book",
            requestHash,
            planHash: "a".repeat(64),
            bookingEffectId: null,
          },
        },
      })),
    };
    return prisma as unknown as PrismaClient;
  }

  function bookingDeps(events: object[] = []) {
    return {
      prisma: withEvidence(calendarEvidenceHash(request)), events: {} as never,
      connector: {
        resolveCall: async (call: { route: object }) => ({ tool: { route: call.route, inputSchema: { type: "object" } }, call }),
        async *execute() {
          yield { type: "result", data: { content: [], structuredContent: { events } } };
        },
      } as never,
    };
  }

  it("does not bind or send a previously approved slot taken while the card was open", async () => {
    vi.mocked(loadVerifiedRecruitingSchedulingPlan).mockResolvedValue(plan as never);
    const send = vi.fn();
    const scheduling = schedulingTool(bookingDeps([{
      id: "new-event", start: { dateTime: interval.startTime }, end: { dateTime: interval.endTime },
    }]), send);
    await expect(scheduling.dispatch(request as never, callWith(ledger()), "effect-1")).rejects.toThrow("busy");
    expect(bindRecruitingSchedulingOperation).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
    vi.restoreAllMocks();
  });

  it.each([
    ["ready", 1],
    ["delayed", 2],
    ["pending", 3],
    ["offline", 1],
    ["changed", 1],
    ["abort", 1],
    ["expired", 1],
  ] as const)("reads Meet on the original calendar without resending (%s)", async (state, count) => {
    vi.useFakeTimers({ now: Date.parse("2027-01-11T18:00:00Z") });
    const video = {
      ...plan,
      addGoogleMeetUrl: true,
      calendar: { ...plan.calendar, start: "2027-01-14T18:30:00Z", end: "2027-01-14T19:00:00Z" },
      interviewer: { name: "Sam", email: "sam@example.test" },
    };
    vi.mocked(loadVerifiedRecruitingSchedulingPlan).mockResolvedValue(video as never);
    const booked = {
      id: "event-a",
      start: { dateTime: video.calendar.start },
      end: { dateTime: video.calendar.end },
      attendees: [{ email: video.candidate.email }, { email: video.interviewer.email }],
    };
    const conferenceUrl = "https://meet.google.com/abc-defg-hij";
    const send = vi.fn(async () => ({
      status: "sent" as const, result: { structuredContent: booked },
    }));
    const controller = new AbortController();
    const ids = new Set<string>();
    const read = vi.fn(async (route: unknown, id: string, call: ToolCall) => {
      ids.add(call.invocationId);
      if (state === "offline") throw new Error("offline");
      if (state === "abort") controller.abort();
      if (state === "expired") vi.setSystemTime(new Date(video.calendar.start));
      if (state === "changed") return { structuredContent: { ...booked, attendees: [] } };
      return {
        structuredContent: state === "ready" || (state === "delayed" && ids.size === 2)
          ? { ...booked, conferenceUrl }
          : booked,
      };
    });
    const scheduling = schedulingTool(bookingDeps(), send, read);
    const call = { ...callWith(ledger()), signal: controller.signal };
    const dispatched = scheduling.dispatch(request as never, call, "effect-1");
    await vi.runAllTimersAsync();
    const ready = state === "ready" || state === "delayed";
    await expect(dispatched).resolves.toMatchObject({
      status: "sent",
      result: { eventId: booked.id, ...(ready ? { conferenceUrl } : { meetingLinkPending: true }) },
    });
    expect(read).toHaveBeenCalledTimes(count);
    expect(ids.size).toBe(count);
    for (const [route, id] of read.mock.calls) {
      expect(route).toMatchObject({ resourceId: "cal", resourceRevision: 1 });
      expect(id).toBe(booked.id);
    }
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("books only the request the card showed, once, through the connector send", async () => {
    vi.mocked(loadVerifiedRecruitingSchedulingPlan).mockResolvedValue(plan as never);
    const send = vi.fn(async () => ({ status: "sent" as const, result: { booked: true } }));
    const scheduling = schedulingTool(bookingDeps(), send);
    // A plan whose request differs from the card's is refused before anything is sent.
    const changed = (await definitionNamed(
      "recruiting_scheduling",
      withEvidence("b".repeat(64)),
      send as never,
    )) as SendToolDefinition;
    await expect(
      changed.dispatch(request as never, callWith(ledger()), "effect-1"),
    ).rejects.toThrow("nothing was sent");
    expect(send).not.toHaveBeenCalled();
    expect(bindRecruitingSchedulingOperation).not.toHaveBeenCalled();
    await expect(
      scheduling.dispatch(request as never, callWith(ledger()), "effect-1"),
    ).resolves.toEqual({ status: "sent", result: { booked: true } });
    expect(bindRecruitingSchedulingOperation).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ args: { summary: "Interview", ...interval }, schedulingCandidate: plan.candidate.email }),
      "effect-1",
      {},
    );
  });
});

describe("recruiting_crm_import", () => {
  const input = {
    roleId: "role",
    candidateKey: "linkedin:/in/jane-doe",
    bindingEffectId: "binding-1",
    sourceEffectId: "page-1",
    rowIndex: 0,
  };
  const route = {
    connectorId: "mcp",
    resourceId: "crm",
    resourceRevision: 1,
    toolName: "crm_import_candidate",
  };

  it("sends nothing and reports an import whose earlier outcome is unknown", async () => {
    vi.mocked(resolveRecruitingCrmImport).mockResolvedValue({
      route,
      args: { a: 1 },
      effect: { kind: "crm__crm_import_candidate", request: ["stored"] },
    } as never);
    vi.mocked(admitRecruitingCrmImport).mockResolvedValue({
      status: "unknown",
      effect: { id: "effect-1" },
    } as never);
    const send = vi.fn();
    const crmImport = (await definitionNamed(
      "recruiting_crm_import",
      turnPrisma(),
      send as never,
    )) as ActionToolDefinition;
    await expect(crmImport.run(input, callWith(ledger()))).rejects.toThrow("unknown outcome");
    expect(send).not.toHaveBeenCalled();
  });

  it("calls the connector once under the effect the import claimed", async () => {
    vi.mocked(resolveRecruitingCrmImport).mockResolvedValue({
      route,
      args: { a: 1 },
      effect: { kind: "crm__crm_import_candidate", request: ["stored"] },
    } as never);
    vi.mocked(admitRecruitingCrmImport).mockResolvedValue({
      status: "ready",
      effect: { id: "effect-1", kind: "crm__crm_import_candidate", request: ["stored"] },
    } as never);
    vi.mocked(claimRecruitingCrmImport).mockResolvedValue(true);
    const send = vi.fn(async () => ({ status: "sent" as const, result: { imported: true } }));
    const crmImport = (await definitionNamed(
      "recruiting_crm_import",
      turnPrisma(),
      send as never,
    )) as ActionToolDefinition;
    await expect(crmImport.run(input, callWith(ledger()))).resolves.toEqual({ imported: true });
    expect(send).toHaveBeenCalledWith(
      expect.anything(),
      { tool: { name: "crm__crm_import_candidate", route }, args: { a: 1 } },
      "effect-1",
      {},
      { begun: true },
    );
    expect(vi.mocked(admitRecruitingCrmImport).mock.calls[0]?.[4]).toEqual({
      effectKind: "crm__crm_import_candidate",
      effectRequest: ["stored"],
    });
  });
});

describe("first search after saving requirements", () => {
  const progress = {
    requestId: "original-request",
    target: 10,
    remaining: 10,
    counted: 0,
    stopped: false,
  };
  const source = {
    id: "original-request",
    clientNonce: null,
    blocks: [
      {
        kind: "text",
        text: "Open a backend role and save these requirements: Go, payments.",
      },
    ],
  };
  const findMessage = vi.fn();
  const prisma = {
    message: { findFirst: findMessage },
    recruitingCalibrationRound: { findFirst: vi.fn(async () => null) },
  } as unknown as PrismaClient;
  beforeEach(() => {
    vi.mocked(roleRequestProgress).mockResolvedValue(progress);
    findMessage.mockResolvedValue(source);
    vi.mocked(prisma.recruitingCalibrationRound.findFirst).mockResolvedValue(
      null,
    );
  });

  it("passes the saved request's original words to the existing search with one request-scoped invocation", async () => {
    const dispatch = vi.fn(async () => ({ id: "search-receipt" }));
    await startOpeningSearchAfterSave(
      prisma,
      callWith(ledger()),
      "role",
      "original-request",
      async () => ({ run: dispatch }),
    );
    await startOpeningSearchAfterSave(
      prisma,
      { ...callWith(ledger()), invocationId: "save-again" },
      "role",
      "original-request",
      async () => ({ run: dispatch }),
    );
    expect(dispatch).toHaveBeenCalledTimes(2);
    const [args, first] = dispatch.mock.calls[0] as unknown as [
      object,
      ToolCall,
    ];
    const [, repeated] = dispatch.mock.calls[1] as unknown as [
      object,
      ToolCall,
    ];
    expect(args).toEqual({
      query: source.blocks[0]!.text,
      requestedPeople: 10,
    });
    expect(first.invocationId).toBe(repeated.invocationId);
    expect(first.operationId).toBe("run-1");
    expect(first.scope).toEqual(scope);
    expect(prisma.message.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          id: "original-request",
          role: "user",
          botId: null,
          thread: { userId: "user", spaceId: "space" },
        }),
      }),
    );
  });

  it("dispatches only from the successful requirements save entry point", async () => {
    const db = turnPrisma();
    vi.mocked(db.run.findFirst).mockResolvedValue({ id: "run-1", spaceId: "space", userId: "user", threadId: "thread", botId: "bot", trigger: "user", sourceMessageId: "original-request" } as never);
    vi.mocked(db.thread.findFirst).mockResolvedValue({
      id: "thread",
      groupId: null,
      activeRecruitingRoleId: "role",
    } as never);
    Object.assign(db, {
      recruitingCalibrationRound: prisma.recruitingCalibrationRound,
    });
    vi.mocked(db.message.findFirst).mockResolvedValue(source as never);
    vi.mocked(executeRecruitingRoleTool).mockResolvedValue({
      status: "saved",
      workspace: null,
      source: null,
      changed: true,
    } as never);
    const dispatch = vi.fn(async () => ({ id: "provider-run" }));
    const tool = roleTool(
      { prisma: db, artifacts: {} as never, events: {} as never },
      async () => ({ run: dispatch }),
    );
    const saved = await tool.run(
      { operation: "update", criteria: { upsert: [] } },
      callWith(ledger()),
    );
    expect(saved).toMatchObject({
      changed: true,
      firstSearch: { id: "provider-run" },
    });
    expect(dispatch).toHaveBeenCalledTimes(1);
    await tool.run(
      { operation: "update", title: "Renamed" },
      callWith(ledger()),
    );
    await tool.run({ operation: "read" }, callWith(ledger()));
    expect(dispatch).toHaveBeenCalledTimes(1);
  });

  it("does not dispatch from the original run after a newer recruiter message has arrived", async () => {
    const db = turnPrisma();
    vi.mocked(db.run.findFirst).mockResolvedValue({ id: "run-1", spaceId: "space", userId: "user", threadId: "thread", botId: "bot", trigger: "user", sourceMessageId: "original-request" } as never);
    vi.mocked(db.thread.findFirst).mockResolvedValue({ id: "thread", groupId: null, activeRecruitingRoleId: "role" } as never);
    Object.assign(db, { recruitingCalibrationRound: prisma.recruitingCalibrationRound });
    vi.mocked(db.message.findFirst).mockImplementation((args) => Promise.resolve(args?.orderBy
      ? { id: "later-message", clientNonce: null, blocks: [{ kind: "text", text: "Save the requirements but do not search yet." }] }
      : source) as never);
    vi.mocked(executeRecruitingRoleTool).mockResolvedValue({ status: "saved", workspace: null, source: null, changed: true } as never);
    const dispatch = vi.fn(async () => ({ id: "unexpected-search" }));
    const tool = roleTool({ prisma: db, artifacts: {} as never, events: {} as never }, async () => ({ run: dispatch }));
    await tool.run({ operation: "update", criteria: { upsert: [] } }, callWith(ledger()));
    expect(dispatch).not.toHaveBeenCalled();
  });

  it("keeps an explicit Chinese no-search opening unstarted through repeated saves and later clarification", async () => {
    const opening = { id: "copied-no-search", clientNonce: "start-role:sdk-source:original-request", seq: 1,
      role: "user", botId: null, createdAt: new Date("2026-12-17T00:00:00Z"),
      blocks: [{ kind: "text", text: "开一个后端岗位，保存 Go 和支付经验要求，先别搜索。" }] };
    const db = turnPrisma();
    const tx = { $queryRaw: vi.fn(async () => [{ id: "role", found: false }]),
      recruitingSearchRequest: { findFirst: vi.fn(async () => null), create: vi.fn() },
      message: { findUnique: vi.fn(async () => opening) } };
    Object.assign(db, { $transaction: async (work: (tx: unknown) => unknown) => work(tx) });
    // Exercise the real opening-request guard using the structured quote passed by Kruit.
    await expect(recordOpeningRequest(db, { userId: "user", spaceId: "space", roleId: "role", threadId: "thread" },
      opening.clientNonce, 10, "先别搜索")).resolves.toBeNull();
    expect(tx.recruitingSearchRequest.create).not.toHaveBeenCalled();
    vi.mocked(roleRequestProgress).mockResolvedValue({ ...progress, requestId: null, target: null, remaining: null });
    vi.mocked(db.run.findFirst).mockResolvedValue({ id: "run-1", spaceId: "space", userId: "user", threadId: "thread", botId: "bot", trigger: "user", sourceMessageId: opening.id } as never);
    vi.mocked(db.thread.findFirst).mockResolvedValue({ id: "thread", groupId: null, activeRecruitingRoleId: "role" } as never);
    vi.mocked(executeRecruitingRoleTool).mockResolvedValue({ status: "saved", workspace: null, source: null, changed: true } as never);
    const dispatch = vi.fn();
    const tool = roleTool({ prisma: db, artifacts: {} as never, events: {} as never }, async () => ({ run: dispatch }));
    await tool.run({ operation: "update", criteria: { upsert: [] } }, callWith(ledger()));
    await tool.run({ operation: "update", criteria: { upsert: [] } }, { ...callWith(ledger()), invocationId: "save-twice" });
    vi.mocked(db.run.findFirst).mockResolvedValue({ id: "run-2", spaceId: "space", userId: "user", threadId: "thread", botId: "bot", trigger: "user", sourceMessageId: "clarification-only" } as never);
    await tool.run({ operation: "update", criteria: { upsert: [] } }, { ...callWith(ledger()), operationId: "run-2", invocationId: "save-clarification" });
    expect(dispatch).not.toHaveBeenCalled();
  });

  it("does not reuse the opening grant on a later message that narrows the work", async () => {
    findMessage.mockResolvedValue({ clientNonce: null, blocks: [{ kind: "text", text: "Save the requirements but do not search yet." }] });
    const dispatch = vi.fn();
    await startOpeningSearchAfterSave(prisma, callWith(ledger()), "role", "later-message", async () => ({ run: dispatch }));
    expect(dispatch).not.toHaveBeenCalled();
  });

  it("recognizes the role copy of the original Kruit opening source", async () => {
    findMessage.mockImplementation(async (args) =>
      args.where.id === source.id ? source : {
        id: "copied-source", clientNonce: "start-role:sdk-source:original-request",
      },
    );
    const dispatch = vi.fn(async () => ({}));
    await startOpeningSearchAfterSave(prisma, callWith(ledger()), "role", "copied-source", async () => ({ run: dispatch }));
    expect(dispatch).toHaveBeenCalledTimes(1);
  });

  it("uses the saved requirements for an attachment-only original", async () => {
    findMessage.mockResolvedValue({
      id: "original-request",
      blocks: [{ kind: "file", artifactId: "jd", name: "Role.pdf" }],
    });
    vi.mocked(roleSearchRequirementsSnapshot).mockResolvedValue({
      revision: 2,
      hardCriteria: [],
      searchBrief: "## Requirements\n- Go and payments",
    });
    const dispatch = vi.fn(async () => ({}));
    await startOpeningSearchAfterSave(
      prisma,
      callWith(ledger()),
      "role",
      "original-request",
      async () => ({ run: dispatch }),
    );
    expect(dispatch).toHaveBeenCalledWith(
      expect.objectContaining({ query: "## Requirements\n- Go and payments" }),
      expect.any(Object),
    );
  });

  it.each(["sequential", "concurrent"])("two %s requirement saves dispatch the provider only once through the shared ledger", async (mode) => {
    let receipt: JsonValue | undefined;
    let begun = false;
    const effects = {
      claim: vi.fn(async () => ({
        effectId: "opening-effect",
        ...(receipt
          ? { duplicate: { status: "completed", result: receipt } }
          : {}),
      })),
      begin: vi.fn(async () => { if (begun) return false; begun = true; return true; }),
      complete: vi.fn(async (_id, _status, result) => {
        receipt = result;
      }),
      outcome: vi.fn(),
    } as ConnectorCatalogDeps["effects"];
    const execute = vi.fn(async function* () {
      yield { type: "result", data: { id: "provider-run" } };
    });
    const definition = readDefinition(
      {
        prisma: { ...prisma, externalEffect: { findUnique: async () => receipt ? { status: "completed", result: receipt } : { status: "executing", result: null } } } as unknown as PrismaClient,
        effects,
        connector: { execute } as never,
        context: async () => ({
          operationId: "run-1",
          traceId: "run-1",
          spaceId: "space",
          userId: "user",
          botId: "bot",
          signal: new AbortController().signal,
        }),
      },
      {
        name: "people_search__agent_run",
        description: "Search",
        parameters: {},
        route: {
          connectorId: "mcp",
          resourceId: "assigned-search",
          toolName: "agent_run",
        },
      } as never,
      "people_search__agent_run",
      PLATFORM_PEOPLE_SEARCH_ENDPOINT,
    );
    const call = callWith(effects);
    const save = (invocationId: string) => startOpeningSearchAfterSave(
      prisma, { ...call, invocationId }, "role", "original-request",
      async () => definition,
    );
    if (mode === "sequential") {
      await save("save-one");
      await save("save-two");
    } else {
      const results = await Promise.allSettled([save("save-one"), save("save-two")]);
      expect(results.some((result) => result.status === "fulfilled")).toBe(true);
    }
    expect(execute).toHaveBeenCalledTimes(1);
    expect(effects.claim).toHaveBeenCalledTimes(2);
    expect(vi.mocked(effects.claim).mock.calls[0]![0].idempotencyKey).toEqual(
      vi.mocked(effects.claim).mock.calls[1]![0].idempotencyKey,
    );
  });

  it.each([
    { requestId: null },
    { stopped: true },
    { activeSearchRunId: "running" },
    { unconfirmedSearch: true },
    { searchDelivery: "pending" },
    { awaitingFirstTenReview: true },
    { remaining: 0 },
    { limit: "account" },
    { searchBudget: { firstStartedAt: "2026-12-17T00:00:00Z" } },
  ])(
    "does not dispatch when saved facts block a first search: %j",
    async (change) => {
      vi.mocked(roleRequestProgress).mockResolvedValue({
        ...progress,
        ...change,
      } as never);
      const dispatch = vi.fn();
      await startOpeningSearchAfterSave(
        prisma,
        callWith(ledger()),
        "role",
        "original-request",
        async () => ({ run: dispatch }),
      );
      expect(dispatch).not.toHaveBeenCalled();
    },
  );

  it("does not dispatch a new first search after a round was shown", async () => {
    vi.mocked(prisma.recruitingCalibrationRound.findFirst).mockResolvedValue({
      id: "round",
    } as never);
    const dispatch = vi.fn();
    await startOpeningSearchAfterSave(
      prisma,
      callWith(ledger()),
      "role",
      "original-request",
      async () => ({ run: dispatch }),
    );
    expect(dispatch).not.toHaveBeenCalled();
  });

  it("does not invent a query when the authorized source is missing", async () => {
    findMessage.mockImplementation(async (args) => args.select.blocks ? null : source);
    const dispatch = vi.fn();
    await expect(
      startOpeningSearchAfterSave(prisma, callWith(ledger()), "role", "original-request", async () => ({ run: dispatch })),
    ).rejects.toThrow("source");
    expect(dispatch).not.toHaveBeenCalled();
  });
});
