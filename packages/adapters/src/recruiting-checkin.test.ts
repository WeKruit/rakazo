import type { JobPublisher } from "@rakazo/adapter-kit";
import type { PrismaClient } from "@rakazo/db";
import { createDb, Prisma } from "@rakazo/db";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { RecruitingRoleReply } from "./recruiting-tools.js";

const recruitingRoleContactScope = vi.fn();
const readRecruitingRoleRepliesSince = vi.fn();
const getRecruitingCorrespondence = vi.fn();
const projectRecruitingInboxMessages = vi.fn(async (..._args: unknown[]) => undefined);
const listRecruitingSchedulingPlans = vi.fn(async (..._args: unknown[]) => ({
  plans: [] as unknown[],
}));
/** The wakes a check-in starts: their text and the facts they carry. */
const submitConversationWakeOnce = vi.fn(
  async (
    _tx: unknown,
    _key: unknown,
    _input: { kind?: string; payload: Record<string, unknown> },
  ) => ({
    sessionId: "session",
    inputId: "input",
    seq: 1,
  }),
);
vi.mock("@rakazo/domain/mail", async (original) => ({
  ...(await original<typeof import("@rakazo/domain/mail")>()),
  readRecruitingGmailSends: vi.fn(async () => []),
  readRoleMailContacts: async () => [],
  projectRecruitingInboxMessages: (...args: unknown[]) => projectRecruitingInboxMessages(...args),
}));
vi.mock("@rakazo/domain/candidates", async (original) => ({
  ...(await original<typeof import("@rakazo/domain/candidates")>()),
  recruitingRoleContactScope: (...args: unknown[]) => recruitingRoleContactScope(...args),
}));
vi.mock("@rakazo/domain/interviews", async (original) => ({
  ...(await original<typeof import("@rakazo/domain/interviews")>()),
  listRecruitingSchedulingPlans: (...args: unknown[]) => listRecruitingSchedulingPlans(...args),
}));
vi.mock("@rakazo/domain/conversations", async (original) => ({
  ...(await original<typeof import("@rakazo/domain/conversations")>()),
  submitConversationWakeOnce: (...args: Parameters<typeof submitConversationWakeOnce>) =>
    submitConversationWakeOnce(...args),
}));
const cursorState = new Map<string, { through: string }>();
vi.mock("./mailbox-cursor.js", () => ({
  readMailboxCursor: async (_db: unknown, _actor: unknown, key: string) =>
    cursorState.get(key) ?? null,
  advanceMailboxCursor: async (
    _db: unknown,
    _actor: unknown,
    key: string,
    old: unknown,
    next: { through: string },
  ) => {
    if ((cursorState.get(key) ?? null) !== old) return false;
    cursorState.set(key, next);
    return true;
  },
}));
const readHistory = vi.fn();
vi.mock("./candidate-mail-arrival.js", async (original) => ({
  ...(await original<typeof import("./candidate-mail-arrival.js")>()),
  roleCandidateMailHistory: (...a: unknown[]) => readHistory(...a),
}));
vi.mock("./recruiting/search/research.js", async (original) => ({
  ...(await original<typeof import("./recruiting/search/research.js")>()),
  readContactLookups: async () => ({ emails: new Map(), searched: new Map(), jobs: new Map() }),
}));
vi.mock("./recruiting-tools.js", () => ({
  readRecruitingRoleRepliesSince: (...args: unknown[]) => readRecruitingRoleRepliesSince(...args),
}));
vi.mock("./recruiting-reads.js", () => ({
  getRecruitingCorrespondence: (...args: unknown[]) => getRecruitingCorrespondence(...args),
}));

const { recruitingCheckinPrompt, startRecruitingCheckin, sweepRecruitingCheckins } = await import(
  "./recruiting-checkin.js"
);

const now = Date.parse("2026-10-30T12:00:00Z");
const target = {
  mcpServerId: "crm-server",
  serverRevision: 1,
  organizationId: "org",
  crmRoleId: "crm-role",
  clientLabel: "Northwind",
  roleLabel: "Platform lead",
};
const reply = (id: string, body: string, subject = "Re: Platform lead"): RecruitingRoleReply => ({
  id,
  crmCandidateId: `candidate-${id}`,
  name: `Person ${id}`,
  email: `${id}@example.test`,
  at: "2026-10-30T11:00:00Z",
  from: `${id}@example.test`,
  subject,
  body,
});

it("counts separate incoming messages from the same candidate", () => {
  const first = reply("one", "What is the salary range?");
  const second = { ...first, id: "two", body: "How does on-call work?" };
  const prompt = recruitingCheckinPrompt([first, second], {
    setAside: 0,
    notListed: 0,
    unread: [],
  });
  expect(prompt).toContain("2 new incoming messages since the last check");
  expect(prompt).toContain("(reply id: one)");
  expect(prompt).toContain("(reply id: two)");
});

it("scopes each unsolicited update to the originals in its own notification", () => {
  const first = reply("one", "Please share the salary range.");
  const second = reply("two", "That range works for me.");
  const facts = { setAside: 0, notListed: 0, unread: [] };
  for (const [current, other] of [
    [first, second],
    [second, first],
  ] as const) {
    const prompt = recruitingCheckinPrompt([current], facts);
    expect(prompt).toContain(current.body);
    expect(prompt).not.toContain(other.body);
  }
});

function fixture(options: {
  busy?: boolean;
  replies?: RecruitingRoleReply[];
  earlier?: Array<{ createdAt: Date; payload: Record<string, unknown> }>;
  /** Whether the role's CRM read covered the whole window. */
  complete?: boolean;
  /** A conversation with no role that emailed people from its own one-off campaigns. */
  direct?: Array<{ request: unknown; result: unknown }>;
  /** Saved tool calls of the conversation: Gmail sends and reads by id. */
  calls?: Array<{ request: unknown; result: unknown }>;
  /** The role's stored records of the repliers; left out, they cannot be read. */
  records?: {
    occurrences: unknown[];
    contacts: unknown[];
    mail: unknown[];
  };
}) {
  const runCreate = vi.fn(async (_args: { data: Record<string, unknown> }) => ({
    id: "checkin-run",
  }));
  const taskCreate = vi.fn(async (_args: { data: Record<string, unknown> }) => ({ id: "task" }));
  const tx = {
    sessionInput: { findMany: vi.fn(async () => []) },
    thread: { updateMany: vi.fn(async () => ({ count: 1 })) },
    run: { findFirst: vi.fn(async () => null), create: runCreate },
    task: { create: taskCreate },
  };
  const prisma = {
    thread: {
      findUnique: vi.fn(async () => ({
        id: "thread",
        spaceId: "space",
        userId: "user",
        botId: null,
        groupId: "group",
        activeRecruitingRole: options.direct
          ? null
          : { id: "role", userId: "user", archivedAt: null },
      })),
    },
    externalEffect: {
      // Saved tool calls are matched by their catalog marker.
      findMany: vi.fn(async (args: { where: { request?: { path?: string[] } } }) =>
        args.where.request?.path?.[0] === "0" ? (options.calls ?? []) : (options.direct ?? []),
      ),
    },
    mcpServer: {
      findMany: vi.fn(async () => [
        { id: "gmail-server", name: "Gmail" },
        { id: "mail-server", name: "Mail" },
      ]),
    },
    run: { findFirst: vi.fn(async () => (options.busy ? { id: "busy" } : null)) },
    sessionInput: { findMany: vi.fn(async () => options.earlier ?? []) },
    chatGroupMember: {
      findMany: vi.fn(async () => [
        {
          botId: "outreach",
          bot: { name: "Outreach", spawnKey: "recruiting:x:outreach", archivedAt: null },
        },
        { botId: "main", bot: { name: "Main", spawnKey: "recruiting:x:main", archivedAt: null } },
      ]),
    },
    botMcpServer: {
      findMany: vi.fn(async () => [{ botId: "outreach" }]),
      findFirst: vi.fn(async () => ({ botId: "outreach", server: { revision: 3 } })),
    },
    $transaction: vi.fn(async (work: (client: typeof tx) => unknown) => work(tx)),
    ...(options.records
      ? {
          recruitingRoleCampaign: { findMany: vi.fn(async () => []) },
          recruitingCandidate: {
            findMany: vi.fn(async () =>
              options.records!.occurrences.map((value) => {
                const row = value as { candidateKey: string; candidate: object };
                return { ...row.candidate, candidateKey: row.candidateKey };
              }),
            ),
          },
          recruitingCandidateOccurrence: {
            findMany: vi.fn(async () => options.records!.occurrences),
          },
          recruitingCrmContact: { findMany: vi.fn(async () => options.records!.contacts) },
          $queryRaw: vi.fn(async () => options.records!.mail),
        }
      : {}),
  } as unknown as PrismaClient;
  const jobs = { enqueue: vi.fn(async () => undefined) } as unknown as JobPublisher & {
    enqueue: ReturnType<typeof vi.fn>;
  };
  readRecruitingRoleRepliesSince.mockResolvedValue({
    replies: options.replies ?? [],
    complete: options.complete ?? true,
  });
  readHistory.mockImplementation(async (_db, _actor, _role, email) => ({
    messages: (options.records?.mail ?? []).flatMap((v) => {
      const r = v as { address: string; direction: string; at: Date };
      return r.address === email ? [{ direction: r.direction, date: r.at.toISOString() }] : [];
    }),
    nextCursor: null,
  }));
  return { prisma, jobs, runCreate, taskCreate };
}

const start = (
  deps: ReturnType<typeof fixture>,
  execute: (call: { tool: string; args: Record<string, unknown> }) => unknown = () => undefined,
  at = now,
) =>
  startRecruitingCheckin(
    {
      prisma: deps.prisma,
      jobs: deps.jobs,
      events: { wakeSessions: vi.fn(async () => undefined) },
      connector: {
        execute: async function* (call: { tool: string; args: Record<string, unknown> }) {
          yield { type: "result" as const, data: execute(call) };
        },
      } as never,
    },
    { threadId: "thread" },
    at,
  );

beforeEach(() => {
  cursorState.clear();
  recruitingRoleContactScope.mockReset();
  recruitingRoleContactScope.mockResolvedValue({
    sourceThreadId: "thread",
    identityIds: new Map(),
    target,
  });
  readRecruitingRoleRepliesSince.mockReset();
  getRecruitingCorrespondence.mockReset();
  projectRecruitingInboxMessages.mockClear();
  submitConversationWakeOnce.mockClear();
});

/** The one wake the check-in started, or undefined. */
const woke = () => {
  expect(submitConversationWakeOnce.mock.calls.length).toBeLessThanOrEqual(1);
  return submitConversationWakeOnce.mock.calls[0]?.[2].payload as
    | { text: string; checkinReplyIds: string[]; checkinUnread?: string[] }
    | undefined;
};

/** A saved Gmail send from this conversation: one email in its own thread. */
const gmailSend = (n: number) => ({
  request: [
    "__rakazoCatalogTool",
    "direct",
    {
      route: {
        connectorId: "mcp",
        resourceId: "gmail-server",
        resourceRevision: 3,
        toolName: "send_message",
      },
      args: { to: [`p${n}@example.test`], subject: "Platform lead", body: "Hi" },
    },
  ],
  result: {
    structuredContent: {
      sent: true,
      to: `p${n}@example.test`,
      messageId: `sent-${n}`,
      threadId: `thread-${n}`,
    },
  },
});
/** A Gmail thread as get_thread returns it: our email, then the messages given. */
const gmailThread = (n: number, messages: Record<string, unknown>[]) => ({
  structuredContent: {
    result: {
      id: `thread-${n}`,
      messages: [
        {
          id: `sent-${n}`,
          sender: "Recruiter <recruiter@agency.test>",
          toRecipients: [`p${n}@example.test`],
          subject: "Platform lead",
          date: "2026-10-30T09:00:00Z",
          plaintextBody: "Hi",
          labelIds: ["SENT"],
        },
        ...messages,
      ],
    },
  },
});
const inbound = (id: string, sender: string, body: string, subject = "Re: Platform lead") => ({
  id,
  sender,
  toRecipients: ["recruiter@agency.test"],
  subject,
  date: "2026-10-30T11:00:00Z",
  plaintextBody: body,
  labelIds: ["INBOX", "UNREAD"],
});

describe("startRecruitingCheckin", () => {
  it("projects a no-CRM role's fresh mailbox before preparing the candidate record in its wake", async () => {
    const deps = fixture({ replies: [], records: { occurrences: [], contacts: [], mail: [] } });
    recruitingRoleContactScope.mockResolvedValue({
      sourceThreadId: "thread",
      identityIds: new Map(),
      target: null,
    });
    const mails = [
      {
        providerMessageId: "signed-out",
        direction: "sent",
        date: new Date(now - 1000).toISOString(),
        sender: "me@example.test",
        recipients: ["a@example.test"],
        subject: "Hello",
      },
      {
        providerMessageId: "signed-in",
        direction: "received",
        date: new Date(now).toISOString(),
        sender: "Candidate A <A@Example.test>",
        recipients: ["me@example.test"],
        subject: "Reply",
        body: "Hello again",
      },
    ];
    getRecruitingCorrespondence.mockResolvedValue({
      roleId: "role",
      status: "ready",
      emails: mails,
      connections: [],
      checkedAt: new Date(now).toISOString(),
    });
    await start(deps);
    expect(readHistory).toHaveBeenCalledWith(
      deps.prisma,
      expect.anything(),
      "role",
      "a@example.test",
      undefined,
    );
    expect(projectRecruitingInboxMessages).toHaveBeenCalledWith(
      deps.prisma,
      expect.anything(),
      expect.objectContaining({ roleId: "role", emails: mails }),
    );
    expect(projectRecruitingInboxMessages.mock.invocationCallOrder[0]).toBeLessThan(
      submitConversationWakeOnce.mock.invocationCallOrder[0]!,
    );
  });
  // Stage 12-16: a push came 18 s after the reply; the read answered from saved mail after 3 s
  // while the mail service was still working, and nothing read again until the next sweep.
  it("waits for the mail service and retries when it did not answer, keeping the window", async () => {
    const deps = fixture({ replies: [], records: { occurrences: [], contacts: [], mail: [] } });
    recruitingRoleContactScope.mockResolvedValue({
      sourceThreadId: "thread",
      identityIds: new Map(),
      target: null,
    });
    getRecruitingCorrespondence.mockResolvedValue({
      roleId: "role",
      status: "ready",
      emails: [],
      connections: [
        { name: "Email sending", status: "configured", checkIssue: { status: "failed" } },
      ],
      checkedAt: new Date(now - 3600_000).toISOString(),
    });
    await expect(start(deps)).rejects.toThrow("Check-in read failed: mailbox");
    expect(getRecruitingCorrespondence.mock.calls[0]?.[6]).toMatchObject({ waitForMail: true });
    const key = JSON.stringify(["checkin", "thread", "mailbox", "role"]);
    expect(cursorState.get(key)?.through).not.toBe(new Date(now - 6 * 3600_000).toISOString());
  });
  it("a reply that lands while the conversation is busy enters its session at once, as a follow-up", async () => {
    const deps = fixture({ busy: true, replies: [reply("a", "Interested!")] });
    await start(deps);
    expect(readRecruitingRoleRepliesSince).toHaveBeenCalled();
    expect(woke()?.checkinReplyIds).toEqual(["a"]);
    // Pi queues a follow-up into a live run and starts a run on an idle lane: nobody retries.
    expect(submitConversationWakeOnce.mock.calls[0]?.[2].kind).toBe("followUp");
    expect(deps.jobs.enqueue).not.toHaveBeenCalled();
  });
});

// A reply is drafted against the candidate's record (11-30): the wake carries it as facts.
describe("startRecruitingCheckin gives each replier's record", () => {
  it("states the hold, CRM stage, stored mail and interview of the person who replied", async () => {
    listRecruitingSchedulingPlans.mockResolvedValueOnce({
      plans: [
        {
          candidate: { email: "A@example.test" },
          calendar: { start: "2026-12-02T17:00:00.000Z" },
          bookingStatus: "completed",
        },
      ],
    });
    const deps = fixture({
      replies: [reply("a", "Still interested?")],
      records: {
        occurrences: [
          {
            email: "A@Example.test",
            candidateKey: "linkedin:/in/person-a",
            candidate: {
              consideration: {
                operation: "hold",
                source: {
                  messageId: "m",
                  threadId: "thread",
                  seq: 1,
                  createdAt: "2026-11-28T10:00:00.000Z",
                  quote: "hold her",
                  actor: { userId: "user", spaceId: "space" },
                },
              },
              verdict: null,
            },
          },
        ],
        contacts: [
          {
            email: "a@example.test",
            crmCandidateId: "candidate-a",
            linkedinUrl: "https://www.linkedin.com/in/person-a",
            stage: "Screen",
            contactStatus: "active",
            outreachStatus: "contacted",
            interest: null,
          },
        ],
        mail: [
          { address: "a@example.test", direction: "sent", at: new Date("2026-11-20T00:00:00Z") },
          {
            address: "a@example.test",
            direction: "received",
            at: new Date("2026-11-21T00:00:00Z"),
          },
        ],
      },
    });
    await start(deps);
    expect(woke()?.text).toContain(
      "  Record: saved in this role; on hold since 2026-11-28; CRM: stage Screen, active, outreach contacted; stored mail with this address: 1 sent, 1 received; interviews: 2026-12-02T17:00:00.000Z (completed).",
    );
  });

  it("says the record was not read when it could not be", async () => {
    const deps = fixture({ replies: [reply("a", "Interested!")] });
    await start(deps);
    expect(woke()?.text).toContain("  Record: not read.");
  });
});

describe("startRecruitingCheckin reads every reply", () => {
  it("reports a real reply whose subject looks like an out-of-office", async () => {
    const deps = fixture({
      replies: [
        reply(
          "a",
          "Back now, and yes, I'm interested. Thursday?",
          "Out of Office Re: Platform lead",
        ),
      ],
    });
    await start(deps);
    expect(woke()?.checkinReplyIds).toEqual(["a"]);
    expect(woke()?.text).toContain("Thursday?");
  });

  it("reads replies in every Gmail thread the conversation emailed from, past twenty", async () => {
    const threads = Array.from({ length: 25 }, (_, n) => n);
    const mail = (call: { tool: string; args: Record<string, unknown> }) => {
      const n = Number(String(call.args.threadId).split("-")[1]);
      if (call.tool === "get_thread")
        return gmailThread(n, [inbound(`reply-${n}`, `p${n}@example.test`, `Answer ${n}`)]);
      return { threadId: call.args.threadId, messages: [] };
    };
    await start(fixture({ direct: [], calls: threads.map(gmailSend) }), mail);
    // One wake lists twenty and says how many more the next check lists.
    const first = woke()!.checkinReplyIds;
    expect(first).toHaveLength(20);
    expect(woke()?.text).toContain("5 more replies are not listed here");
    submitConversationWakeOnce.mockClear();
    await start(
      fixture({
        direct: [],
        calls: threads.map(gmailSend),
        earlier: [{ createdAt: new Date(now - 60_000), payload: { checkinReplyIds: first } }],
      }),
      mail,
    );
    expect(new Set([...first, ...woke()!.checkinReplyIds])).toEqual(
      new Set(threads.map((n) => `reply-${n}`)),
    );
  });

  it("delivers a readable Gmail thread while another is down and retries the failed window unchanged", async () => {
    const calls = [gmailSend(1), gmailSend(2)];
    const deps = fixture({ direct: [], calls });
    let down = true;
    const mail = (call: { tool: string; args: Record<string, unknown> }) => {
      const n = Number(String(call.args.threadId).split("-")[1]);
      if (call.tool !== "get_thread") return { messages: [] };
      if (n === 1 && down) throw Error("Source unavailable");
      return gmailThread(n, [inbound("r" + n, "p" + n + "@example.test", "Original " + n)]);
    };
    // The failed read is retried by the job queue, after the readable thread is delivered.
    await expect(start(deps, mail)).rejects.toThrow("Check-in read failed: gmail");
    expect(woke()).toMatchObject({ checkinReplyIds: ["r2"], checkinUnread: ["gmail"] });
    const key = (n: number) =>
      JSON.stringify(["checkin", "thread", "gmail", "gmail-server", "thread-" + n]);
    expect(cursorState.get(key(1))?.through).toBe("2026-10-29T12:00:00.000Z");
    expect(cursorState.get(key(2))?.through).toBe("2026-10-30T06:00:00.000Z");
    const earlier = [{ createdAt: new Date(now), payload: woke()! }];
    down = false;
    submitConversationWakeOnce.mockClear();
    await start(fixture({ direct: [], calls, earlier }), mail, now + 8 * 3600_000);
    expect(woke()?.checkinReplyIds).toEqual(["r1"]);
    expect(cursorState.get(key(1))?.through).toBe("2026-10-30T14:00:00.000Z");
    earlier.unshift({ createdAt: new Date(now + 8 * 3600_000), payload: woke()! });
    submitConversationWakeOnce.mockClear();
    await start(fixture({ direct: [], calls, earlier }), mail, now + 8 * 3600_000);
    expect(woke()).toBeUndefined();
  });

  it.each(["mailbox", "recipient", "thread"])(
    "withholds mail when the live original's %s conflicts with the send receipt",
    async (field) => {
      const send = gmailSend(1);
      const receipt = {
        ...send,
        result: {
          structuredContent: { ...send.result.structuredContent, from: "recruiter@agency.test" },
        },
      };
      const thread = gmailThread(1, [inbound("r1", "p1@example.test", "Private reply")]);
      Object.assign(
        thread.structuredContent.result.messages[0]!,
        field === "mailbox"
          ? { sender: "other@example.test" }
          : field === "recipient"
            ? { toRecipients: ["other@example.test"] }
            : { threadId: "other-thread" },
      );
      const read = vi.fn(() => thread);
      await expect(start(fixture({ direct: [], calls: [receipt] }), read)).rejects.toThrow(
        "Check-in read failed",
      );
      expect(read).toHaveBeenCalledWith(expect.objectContaining({ tool: "get_thread" }));
      expect(woke()).toBeUndefined();
      expect(JSON.stringify(projectRecruitingInboxMessages.mock.calls)).not.toContain(
        "Private reply",
      );
    },
  );

  it("collects a reply from another address and a bounce in an emailed Gmail thread", async () => {
    const deps = fixture({ direct: [], calls: [gmailSend(1)] });
    await start(deps, (call) =>
      call.tool === "get_thread"
        ? gmailThread(1, [
            inbound(
              "colleague",
              "Sam <sam@example.test>",
              "P1 asked me to answer: yes, interested.",
            ),
            inbound(
              "bounce",
              "Mail Delivery Subsystem <mailer-daemon@googlemail.test>",
              "Address not found",
              "Delivery Status Notification (Failure)",
            ),
          ])
        : {
            threadId: "thread-1",
            messages: [
              {
                id: "bounce",
                headers: {
                  "content-type": "multipart/report; report-type=delivery-status; boundary=x",
                },
              },
            ],
          },
    );
    expect(woke()?.checkinReplyIds).toEqual(["colleague", "bounce"]);
    expect(woke()?.text).toContain("delivery status report");
  });

  it("preserves the original Gmail reply headers, HTML body and supplied files in a checked mailbox", async () => {
    const deps = fixture({ direct: [], calls: [gmailSend(1)] });
    await start(deps, (call) =>
      call.tool === "get_thread"
        ? gmailThread(1, [
            {
              ...inbound("with-files", "p1@example.test", ""),
              plaintextBody: undefined,
              htmlBody: "<p>My application.</p>",
              originalMessageId: "initial-envelope",
              attachments: [{ filename: "work.pdf", mimeType: "application/pdf" }],
            },
          ])
        : { threadId: "thread-1", messages: [] },
    );
    expect(projectRecruitingInboxMessages).toHaveBeenCalledWith(
      deps.prisma,
      expect.anything(),
      expect.objectContaining({
        emails: expect.arrayContaining([
          expect.objectContaining({
            providerMessageId: "with-files",
            originalProviderMessageId: "initial-envelope",
            snippet: false,
            body: expect.stringContaining("My application."),
            receivedFiles: [{ name: "work.pdf", mimeType: "application/pdf" }],
          }),
        ]),
      }),
    );
  });
  it("sets aside a Gmail message its mail system marked Auto-Submitted", async () => {
    const deps = fixture({ direct: [], calls: [gmailSend(1), gmailSend(2)] });
    await start(deps, (call) => {
      const n = Number(String(call.args.threadId).split("-")[1]);
      if (call.tool === "get_thread")
        return gmailThread(n, [inbound(`r${n}`, `p${n}@example.test`, `Answer ${n}`)]);
      return {
        threadId: call.args.threadId,
        messages: n === 1 ? [{ id: "r1", headers: { "auto-submitted": "auto-replied" } }] : [],
      };
    });
    expect(woke()?.checkinReplyIds).toEqual(["r2"]);
    expect(woke()?.text).toContain("1 automatic reply");
  });

  it("says in the role chat when a read did not cover every reply", async () => {
    const deps = fixture({ replies: [reply("a", "Interested")], complete: false });
    await start(deps);
    expect(woke()?.checkinUnread).toEqual(["crm"]);
    expect(woke()?.text).toContain("did not read every reply");
  });

  it("says so once even with no new reply, and not again while nothing changed", async () => {
    await start(fixture({ complete: false }));
    expect(woke()?.checkinReplyIds).toEqual([]);
    expect(woke()?.checkinUnread).toEqual(["crm"]);
    submitConversationWakeOnce.mockClear();
    await start(
      fixture({
        complete: false,
        earlier: [{ createdAt: new Date(now - 60_000), payload: { checkinUnread: ["crm"] } }],
      }),
    );
    expect(woke()).toBeUndefined();
  });

  it("keeps a failed read internal when nothing new arrived, and leaves the retry to the queue", async () => {
    const calls = [gmailSend(1), gmailSend(2)];
    const mail = (call: { tool: string; args: Record<string, unknown> }) => {
      const n = Number(String(call.args.threadId).split("-")[1]);
      if (call.tool !== "get_thread") return { messages: [] };
      if (n === 1) throw Error("Source unavailable");
      return gmailThread(n, []);
    };
    await expect(start(fixture({ direct: [], calls }), mail)).rejects.toThrow(
      "Check-in read failed: gmail",
    );
    expect(woke()).toBeUndefined();
    // A page left unread still wakes alongside the failure, and its gap is not hidden.
    submitConversationWakeOnce.mockClear();
    await expect(start(fixture({ complete: false, calls }), mail)).rejects.toThrow(
      "Check-in read failed: gmail",
    );
    expect(woke()?.checkinUnread).toEqual(["crm", "gmail"]);
  });
});

describe("sweepRecruitingCheckins", () => {
  it("offers each role once, from the conversation it was set up in", async () => {
    const prisma = {
      recruitingRoleCampaign: {
        findMany: vi.fn(async () => [{ roleId: "sending-role" }, { roleId: null }]),
      },
      externalEffect: {
        findMany: vi.fn(async (args: { where: { kind: unknown } }) =>
          typeof args.where.kind === "string"
            ? // A one-off campaign from before every email had a role.
              [{ run: { threadId: "main" } }]
            : // Emails sent from a recruiter's own Gmail, here through the catalog's execute
              // tool; another connection's send_message is not Gmail.
              [
                {
                  request: [
                    "__rakazoCatalogTool",
                    "gmail_execute_tool",
                    { id: "send_message", arguments: { to: ["ethan@example.test"] } },
                    {
                      connectorId: "mcp",
                      resourceId: "gmail-id",
                      resourceRevision: 1,
                      toolName: "send_message",
                    },
                  ],
                  result: {
                    structuredContent: {
                      sent: true,
                      to: "ethan@example.test",
                      messageId: "m1",
                      threadId: "t1",
                    },
                  },
                  run: { threadId: "gmail-thread" },
                },
                {
                  request: [
                    "__rakazoCatalogTool",
                    "direct",
                    {
                      route: {
                        connectorId: "mcp",
                        resourceId: "chat-id",
                        resourceRevision: 1,
                        toolName: "send_message",
                      },
                      args: { text: "hi" },
                    },
                  ],
                  result: {
                    structuredContent: { sent: true, to: "x", messageId: "m2", threadId: "t2" },
                  },
                  run: { threadId: "chat-thread" },
                },
              ],
        ),
      },
      mcpServer: { findMany: vi.fn(async () => [{ id: "gmail-id" }]) },
      thread: {
        findMany: vi.fn(async () => [
          { id: "source", activeRecruitingRole: { sourceThreadId: "source" } },
          { id: "other", activeRecruitingRole: { sourceThreadId: "source" } },
          { id: "main", activeRecruitingRole: null },
        ]),
      },
    } as unknown as PrismaClient;
    const jobs = { enqueue: vi.fn(async () => undefined) };
    expect(await sweepRecruitingCheckins({ prisma, jobs, now: new Date(now), batchSize: 10 })).toBe(
      2,
    );
    // The conversation that emailed someone outside a role is checked too.
    expect(jobs.enqueue).toHaveBeenCalledWith(
      expect.objectContaining({ payload: { threadId: "main" } }),
    );
    expect(jobs.enqueue).toHaveBeenCalledWith(
      expect.objectContaining({
        name: "recruiting_checkin.start",
        payload: { threadId: "source" },
      }),
    );
    // Roles that email people are offered too, not only CRM-linked ones.
    const where = (prisma.thread.findMany as ReturnType<typeof vi.fn>).mock.calls[0]![0].where;
    expect(where.OR[0].activeRecruitingRole.OR).toContainEqual({ id: { in: ["sending-role"] } });
    // A conversation that sent through a stored Gmail connection is not, since mail goes only
    // through the platform sending service.
    expect(where.OR[1]).toEqual({ id: { in: ["main"] } });
  });
});

describe("check-in queries", () => {
  it("are valid for the real schema", async () => {
    // Nothing listens on port 1: a valid query fails only on the connection, never on its shape.
    const { prisma, pool } = createDb("postgres://user:pass@127.0.0.1:1/db");
    try {
      const jobs = { enqueue: vi.fn(async () => undefined) };
      const error = await sweepRecruitingCheckins({
        prisma,
        jobs,
        now: new Date(now),
        batchSize: 1,
      }).then(
        () => undefined,
        (caught: unknown) => caught,
      );
      expect(error).toBeDefined();
      expect(error).not.toBeInstanceOf(Prisma.PrismaClientValidationError);
    } finally {
      await pool.end();
    }
  });
});

describe("recipientNames", () => {
  it("names a reply's sender from the recipients this conversation emailed, newest send first", async () => {
    const { recipientNames } = await import("./recruiting-checkin-mail.js");
    const call = (args: Record<string, unknown>) =>
      ({ route: { toolName: "native_instantly_ensure_role_campaign" }, args }) as never;
    const names = recipientNames([
      // A draft that was never sent names nobody.
      { route: { toolName: "create_draft" }, args: { to: "Ada Park <ada@x.test>" } } as never,
      call({ recipients: ["Ada Lin <Ada@x.test>"] }),
      call({ recipients: ["Ada Park <ada@x.test>", "ethan@x.test"] }),
      call({ leads: [{ email: "mia@x.test", first_name: "Mia", last_name: "Chen" }] }),
    ]);
    expect(names.get("ada@x.test")).toBe("Ada Lin");
    expect(names.has("ethan@x.test")).toBe(false);
    expect(names.get("mia@x.test")).toBe("Mia Chen");
  });
});
