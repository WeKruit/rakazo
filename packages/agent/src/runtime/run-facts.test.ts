import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { RoleActivity } from "@rakazo/domain/mail";
import { describe, expect, it, vi } from "vitest";
import type { RunFactsDeps, RunFactsScope } from "./run-facts.js";
import { loadRunFacts, runFactsFor, runFactsText } from "./run-facts.js";
import runContext from "./run-context.json" with { type: "json" };

// Each fact the executor's run setup computed and the session path no longer gave the model
// (LESSONS 11-29: the date was lost in the last runtime move) has one case here.

const scope: RunFactsScope = {
  spaceId: "space",
  userId: "user",
  botId: "bot",
  threadId: "thread",
  groupId: "group",
  recruiting: true,
};

interface Rows {
  accountName?: string;
  inputs?: {
    id: string;
    kind: string;
    trigger: string;
    messageId: string | null;
    payload: unknown;
  }[];
  messages?: { id: string; blocks: unknown }[];
  memory?: Record<string, string>;
  waitingRuns?: string[];
  cardBlocks?: unknown[];
  recentLocale?: string;
  /** The account's spend row as `accountSpend` reads it. */
  spend?: { owner: boolean; capUsd: number | null; ledgerUsd: number | null; lookupsUsd: number };
  previousStopKind?: string | null;
  /** When the person's previous message in this conversation was written. */
  previousPersonMessageAt?: string;
  roles?: RoleActivity[];
  /** The account's MCP server rows and sending mailboxes. */
  servers?: { endpoint: string; secretId: string | null }[];
  mailboxes?: number;
  assignedName?: string;
}

function fakeDeps(
  rows: Rows,
): RunFactsDeps & { reads: string[]; roleReads: { threadId: string; since?: Date }[] } {
  const reads: string[] = [];
  const roleReads: { threadId: string; since?: Date }[] = [];
  const prisma = {
    sessionInput: {
      findMany: async ({ where }: { where: { id: { in: string[] } } }) =>
        (rows.inputs ?? []).filter((input) => where.id.in.includes(input.id)),
    },
    message: {
      findMany: async ({ where }: { where: { id?: { in: string[] }; runId?: unknown } }) => {
        if (where.id) return (rows.messages ?? []).filter((row) => where.id!.in.includes(row.id));
        if (where.runId) return (rows.cardBlocks ?? []).map((blocks) => ({ blocks }));
        // Device metadata on a previous message.
        return rows.recentLocale
          ? [{ blocks: [{ kind: "text", text: "hi", uiLocale: rows.recentLocale }] }]
          : [];
      },
      findFirst: async () =>
        rows.previousPersonMessageAt ? { createdAt: new Date(rows.previousPersonMessageAt) } : null,
    },
    chatGroup: { findMany: async () => [{ thread: { id: "thread" } }] },
    run: {
      findMany: async () => (rows.waitingRuns ?? []).map((id) => ({ id })),
      findFirst: async () =>
        rows.previousStopKind === undefined ? null : { stopKind: rows.previousStopKind },
    },
    user: {
      findUnique: async () => ({
        name: rows.accountName,
        email: "r@agency.test",
        emailVerified: true,
      }),
    },
    sendingMailboxAssignment: { findMany: async () => rows.assignedName === undefined
      ? [] : [{ email: "assigned@outreach.test", displayName: rows.assignedName }] },
    mcpServer: { findMany: async () => rows.servers ?? [] },
    recruitingSendingMailbox: {
      findMany: async () =>
        Array.from({ length: rows.mailboxes ?? 0 }, (_, index) => ({
          id: `mb${index}`,
          email: `sender${index}@outreach.test`,
          displayName: "Sender",
        })),
    },
    deploymentSettings: { findUnique: async () => ({ senderSelfSetup: false }) },
    $queryRaw: async () => (rows.spend ? [rows.spend] : []),
  } as unknown as RunFactsDeps["prisma"];
  return {
    reads,
    roleReads,
    prisma,
    readRoleMail: async () => null,
    readRecruiterMailHistory: async () => null,
    async roleActivity(_actor, input) {
      roleReads.push(input);
      return rows.roles ?? [];
    },
    memory: {
      async read(request) {
        reads.push(request.scope);
        const content = rows.memory?.[request.scope];
        return {
          documents: content
            ? [{ id: request.scope, path: "MEMORY.md", content, revision: 1 }]
            : [],
        } as never;
      },
    },
  };
}

const prompt = (...inputIds: string[]): AgentMessage[] =>
  inputIds.map(
    (id) =>
      ({
        role: "user",
        content: [{ type: "text", text: "words" }],
        timestamp: 0,
        rakazoInputId: id,
      }) as AgentMessage,
  );

const person = (id: string, messageId = `m-${id}`) => ({
  id,
  kind: "message",
  trigger: "follow_up",
  messageId,
  payload: { text: "find ten" },
});

describe("run facts", () => {
  it("supplies the authenticated recruiter's display name to a role drafting their mail", async () => {
    const context = fakeDeps({accountName: "Sam Rivera"});
    const facts = await loadRunFacts(context, scope, [], new AbortController().signal);
    expect(runFactsText(facts)).toContain('account display name: "Sam Rivera"');
  });
  it("names why the run started from the input row, never its words", async () => {
    const deps = fakeDeps({
      inputs: [
        person("a"),
        {
          id: "b",
          kind: "message",
          trigger: "routine",
          messageId: null,
          payload: { text: "x", routineId: "r", scheduledFor: "2026-12-20T00:00:00Z" },
        },
        {
          id: "c",
          kind: "message",
          trigger: "bot_message",
          messageId: "m",
          payload: { text: "x", internal: true },
        },
        {
          id: "d",
          kind: "cardAnswer",
          trigger: "user",
          messageId: "m-d",
          payload: { text: "yes" },
        },
        { id: "e", kind: "followUp", trigger: "job", messageId: null, payload: { text: "done" } },
      ],
    });
    const facts = await loadRunFacts(
      deps,
      scope,
      prompt("a", "b", "c", "d", "e"),
      new AbortController().signal,
    );
    expect(facts.kinds).toEqual([
      "person",
      "scheduled_routine",
      "teammate_or_server",
      "card_answer",
      "job_result",
    ]);
    expect(runFactsText(facts)).toContain(
      "This run started from: the person's message; a scheduled routine; a teammate or the server, not the person; the person's answer to a card; a background job's result.",
    );
  });

  it("distinguishes Run now and legacy routines from a person using the same words", async () => {
    const routine = { ...person("b"), trigger: "routine", messageId: null };
    const payload = { ...routine.payload, routineId: "r" };
    const deps = fakeDeps({ inputs: [
      person("a"),
      { ...routine, payload: { ...payload, runNow: true } },
      { ...routine, id: "c", payload },
    ] });
    const facts = await loadRunFacts(deps, scope, prompt("a", "b", "c"), new AbortController().signal);
    expect(runFactsText(facts)).toContain("the person's message; a manually started routine; a routine.");
  });

  it("retains the admitted source if the rest of the facts cannot be rendered", async () => {
    const deps = fakeDeps({});
    deps.roleState = async () => ({ count: 1n });
    const input = { ...person("a"), trigger: "routine", messageId: null, payload: { routineId: "r", runNow: true } };
    const message = await runFactsFor(deps, scope)(prompt("a"), new AbortController().signal, input);
    expect(JSON.stringify(message)).toContain("This run started from: a manually started routine.");
    expect(JSON.stringify(message)).toMatch(/could not be read/i);
  });

  it("reuses the durable input already admitted by the SDK only for its exact prompt", async () => {
    const deps = fakeDeps({ inputs: [person("b")] });
    const query = vi.spyOn(deps.prisma.sessionInput, "findMany");
    const signal = new AbortController().signal;
    expect((await loadRunFacts(deps, scope, prompt("a"), signal, person("a"))).kinds).toEqual(["person"]);
    expect(query).not.toHaveBeenCalled();
    expect((await loadRunFacts(deps, scope, prompt("b"), signal, person("a"))).kinds).toEqual(["person"]);
    expect(query).toHaveBeenCalledOnce();
  });

  it("does not dictate a response language from device metadata", async () => {
    const deps = fakeDeps({
      inputs: [person("a")],
      messages: [{ id: "m-a", blocks: [{ kind: "text", text: "找十个人", uiLocale: "zh-CN" }] }],
      recentLocale: "en",
    });
    const facts = await loadRunFacts(deps, scope, prompt("a"), new AbortController().signal);
    expect(facts).not.toHaveProperty("screen");
    expect(runFactsText(facts)).not.toContain("The recruiter's screen is in");
  });

  it("does not use another conversation to set a response language", async () => {
    const deps = fakeDeps({
      inputs: [{ ...person("a"), payload: { text: "x", internal: true } }],
      recentLocale: "zh-TW",
    });
    const facts = await loadRunFacts(deps, scope, prompt("a"), new AbortController().signal);
    expect(facts).not.toHaveProperty("screen");
  });

  it("lists approval cards still waiting when the person writes", async () => {
    const deps = fakeDeps({
      inputs: [person("a")],
      waitingRuns: ["run-1"],
      cardBlocks: [
        [{ kind: "ask", status: "pending", approvalEffectId: "e1", text: "Send 3 emails\nto ..." }],
      ],
    });
    const facts = await loadRunFacts(deps, scope, prompt("a"), new AbortController().signal);
    expect(facts.waitingCards).toEqual(["Send 3 emails"]);
    expect(runFactsText(facts)).toContain(
      "Approval cards waiting for the person's press:\n- Send 3 emails",
    );
  });

  it("puts the memory loaded at the start of the run into the run", async () => {
    const long = Array.from({ length: 250 }, (_, index) => `line ${index + 1}`).join("\n");
    const deps = fakeDeps({ inputs: [person("a")], memory: { bot: long, group: "team note" } });
    const facts = await loadRunFacts(deps, scope, prompt("a"), new AbortController().signal);
    expect([...deps.reads].sort()).toEqual(["bot", "group", "user"]);
    expect(facts.memory).toContain("team note");
    expect(facts.memory).toContain("line 200");
    expect(facts.memory).not.toContain("line 201");
    expect(runFactsText(facts)).toContain(facts.memory!);
  });

  it("gives an agent outside recruiting the run kind and memory only", async () => {
    const deps = fakeDeps({
      inputs: [person("a")],
      messages: [{ id: "m-a", blocks: [{ kind: "text", text: "x", uiLocale: "zh-CN" }] }],
      waitingRuns: ["run-1"],
      cardBlocks: [[{ kind: "ask", status: "pending", approvalEffectId: "e1", text: "Send" }]],
    });
    const facts = await loadRunFacts(
      deps,
      { ...scope, recruiting: false },
      prompt("a"),
      new AbortController().signal,
    );
    expect(facts).not.toHaveProperty("screen");
    expect(facts.waitingCards).toEqual([]);
  });

  it("names a fact whose read failed and keeps the facts that were read", async () => {
    const deps = fakeDeps({
      inputs: [person("a")],
      messages: [{ id: "m-a", blocks: [{ kind: "text", text: "x", uiLocale: "zh-CN" }] }],
    });
    deps.memory.read = async (request) => {
      if (request.scope === "user") throw new Error("memory store down");
      return { documents: [] } as never;
    };
    const message = await runFactsFor(deps, scope)(prompt("a"), new AbortController().signal);
    const text = JSON.stringify(message);
    expect(text).toContain("Could not be read this run: the memory");
    expect(text).toContain("This run started from: the person's message.");
    expect(text).not.toContain("The recruiter's screen is in");
  });

  it("states the applicable account-wide ceiling separately from request fees and any actual model stop", async () => {
    const deps = fakeDeps({
      inputs: [person("a")],
      spend: { owner: false, capUsd: 200, ledgerUsd: 0.32, lookupsUsd: 0 },
      previousStopKind: "cost",
      roles: [
        {
          roleId: "r",
          title: "Researcher",
          threadId: "thread",
          progress: {
            requestId: "rq",
            counted: 0,
            target: 5,
            remaining: 5,
            stopped: false,
            searchBudget: {
              approvedTotalUsd: null,
              settledUsd: 0,
              reservedUsd: 0.025,
              firstStartedAt: null,
            },
          },
          search: null,
          waitingOnRecruiter: false,
        },
      ],
    });
    const facts = await loadRunFacts(deps, scope, prompt("a"), new AbortController().signal);
    const text = runFactsText(facts);
    expect(text).not.toContain("confirmed search fees USD 0, reserved USD 0.025");
    expect(text).not.toContain("no separate spending ceiling");
    expect(text).not.toContain("account-wide spending cap for all paid work combined is USD 200");
    expect(text).not.toMatch(/\$200|\$0.32|\$199.68|\$5|120 minutes/);
    expect(text).toContain("previous model run in this conversation stopped at its spending limit");
  });

  it("distinguishes saved contacts from an unstarted search and confirmed sends", () => {
    const text = runFactsText({ kinds: ["person"], waitingCards: [], unread: [], roles: [{
      roleId: "r", threadId: "t", title: "Engineer", search: null, waitingOnRecruiter: false,
      hasSavedCandidates: true,
      progress: { requestId: null, counted: 0, target: null, remaining: null, stopped: false },
    }] });
    expect(text).toContain("no saved search target");
    expect(text).toContain("This role already has saved people");
    expect(text).toContain("Saved people, selected recipients and confirmed sends are distinct");
  });

  it("identifies which limit actually paused the request", () => {
    const role = {
      roleId: "role",
      title: "Engineer",
      threadId: "thread",
      progress: { requestId: "rq", counted: 1, target: 5, remaining: 4, stopped: false },
      search: null,
      waitingOnRecruiter: false,
    };
    for (const [limit, explanation] of [
      ["request_budget", "current search request reached its authorized spending ceiling"],
    ] as const) {
      const text = runFactsText({
        kinds: ["person"],
        waitingCards: [],
        unread: [],
        roles: [{ ...role, progress: { ...role.progress, limit } }],
      });
      expect(text).toContain(explanation);
    }
  });

  it("identifies an actual monthly spending block when it prevents further paid work", async () => {
    const deps = fakeDeps({
      inputs: [person("a")],
      spend: { owner: false, capUsd: 200, ledgerUsd: 201, lookupsUsd: 0 },
    });
    const facts = await loadRunFacts(deps, scope, prompt("a"), new AbortController().signal);
    expect(runFactsText(facts)).toContain("The monthly account spending cap has been reached");
    expect(facts.previousRunLimit).toBeUndefined();
  });

  // R3b (E16, E17): what each role is doing and what changed since the person last wrote, from
  // the roles' records, so the main chat and the role chat answer from the same facts.
  it("states each role's counts and what changed since the person's previous message", async () => {
    const deps = fakeDeps({
      inputs: [person("a")],
      previousPersonMessageAt: "2026-11-29T22:10:00Z",
      roles: [
        {
          roleId: "r1",
          title: "Staff Engineer",
          threadId: "thread",
          progress: { requestId: "request", counted: 12, target: 20, remaining: 8, stopped: false },
          search: { startedAt: "2026-11-30T08:02:00Z", estimateMs: 180_000 },
          waitingOnRecruiter: true,
          since: {
            at: "2026-11-29T22:10:00Z",
            emailsSent: 3,
            emailsApprovedToSend: 2,
            repliesReceived: 1,
          },
        },
        {
          roleId: "observed",
          title: "Observed",
          threadId: "observed-role",
          progress: {
            requestId: "unpublished",
            counted: 0,
            target: 3,
            remaining: 2,
            stopped: false,
            searchDelivery: "blocked",
            verifiedAwaitingPresentation: 1,
            activeSearchRunId: "agent_run_private",
          },
          search: null,
          waitingOnRecruiter: false,
        },
        {
          roleId: "to-start",
          title: "Analyst",
          threadId: "thread-to-start",
          progress: { requestId: "pending", counted: 0, target: 5, remaining: 5, stopped: false },
          search: null,
          waitingOnRecruiter: false,
        },
        {
          roleId: "r2",
          title: "Designer",
          threadId: "thread-2",
          progress: { requestId: "second", counted: 0, target: 5, remaining: 5, stopped: true },
          search: null,
          waitingOnRecruiter: false,
          since: {
            at: "2026-11-29T22:10:00Z",
            emailsSent: 0,
            emailsApprovedToSend: 0,
            repliesReceived: 0,
          },
        },
      ],
    });
    const facts = await loadRunFacts(deps, scope, prompt("a"), new AbortController().signal);
    expect(deps.roleReads).toEqual([
      { threadId: "thread", since: new Date("2026-11-29T22:10:00Z") },
    ]);
    const text = runFactsText(facts);
    expect(text).toContain(
      "asked for 3 on its current request; its latest people-search run finished and the request is not yet met; the chat update is paused",
    );
    expect(text).not.toContain("agent_run_private");
    expect(text).toContain(
      '- "Analyst": asked for 5 on its current request; no active people-search run is recorded.',
    );
    expect(text).toContain(
      '- "Staff Engineer": asked for 20 on its current request; a people search is running (started 2026-11-30 08:02 UTC, estimated 3 min); a card or question waits for the recruiter.\n  Since the person\'s previous message here (2026-11-29 22:10 UTC): 3 emails sent, 2 approved emails queued with the mail service (which went out is in the role\'s sending records), 1 candidate reply received.',
    );
    expect(text).toContain(
      '- "Designer": asked for 5 on its current request, stopped by the recruiter.\n  Since the person\'s previous message here (2026-11-29 22:10 UTC): no emails sent or approved and no candidate replies received.',
    );
  });

  it("gives Kruit the current request's verified people, elapsed time, fees and reservations", async () => {
    const deps = fakeDeps({
      inputs: [person("a")],
      roles: [
        {
          roleId: "platform",
          title: "Platform",
          threadId: "thread",
          progress: {
            requestId: "platform-search",
            counted: 2,
            target: 5,
            remaining: 3,
            stopped: false,
            verifiedAwaitingPresentation: 1,
            searchBudget: {
              approvedTotalUsd: 4,
              settledUsd: 0.025,
              reservedUsd: 1,
              firstStartedAt: "2026-11-30T10:00:00Z",
            },
          },
          search: null,
          waitingOnRecruiter: false,
        },
      ],
    });
    const facts = await loadRunFacts(deps, scope, prompt("a"), new AbortController().signal);
    const text = runFactsText(facts, new Date("2026-11-30T10:22:05Z"));
    expect(text).toContain("asked for 5 on its current request");
    expect(text).not.toContain("cumulative maximum USD 4 for this request");
    expect(text).not.toContain("confirmed search fees USD 0.025, reserved USD 1");
    expect(text).toContain("22 min elapsed");
  });

  it("reads the roles only for the person's own message, and with no since on a first message", async () => {
    const routine = fakeDeps({
      inputs: [{ ...person("a"), payload: { text: "x", routineId: "r" }, messageId: null }],
    });
    await loadRunFacts(routine, scope, prompt("a"), new AbortController().signal);
    expect(routine.roleReads).toEqual([]);
    const first = fakeDeps({ inputs: [person("a")] });
    await loadRunFacts(first, scope, prompt("a"), new AbortController().signal);
    expect(first.roleReads).toEqual([{ threadId: "thread" }]);
  });

  it("re-adds what the recruiter typed only after a compaction; the conversation holds it before", async () => {
    // Stage 12-19: a copy in every run stayed in the history and grew Kruit's requests to 345k tokens.
    const deps = fakeDeps({ inputs: [person("a")], recentLocale: "en" });
    const plain = runFactsText(await loadRunFacts(deps, scope, prompt("a"), new AbortController().signal));
    expect(plain).not.toContain("The recruiter's own messages in this conversation");
    const admitted = { id: "a", kind: "message", trigger: "user", messageId: "m", payload: {}, afterCompaction: true };
    const compacted = runFactsText(
      await loadRunFacts(fakeDeps({ inputs: [person("a")], recentLocale: "en" }), scope, prompt("a"), new AbortController().signal, admitted),
    );
    expect(compacted).toContain("The recruiter's own messages in this conversation, oldest first:");
    expect(compacted).toMatch(/- .*: "hi"/);
  });

  it("names the account's own sending addresses by their sender name in the stored mail headers", async () => {
    // Stage 12-19: every header the run facts listed was "from" the sending address.
    const deps = fakeDeps({ inputs: [person("a")], mailboxes: 1 });
    deps.readRoleMail = async () =>
      ({ messages: [{ direction: "sent", from: "Sender0@outreach.test", to: ["c@x.test"] }] }) as never;
    const text = runFactsText(await loadRunFacts(deps, scope, prompt("a"), new AbortController().signal));
    expect(text).toContain('"from":"Sender"');
    expect(text.toLowerCase()).not.toContain("sender0@outreach.test");
  });

  it("starts every role run, a notice's or a person's, with the role's state read then", async () => {
    const reads: string[] = [];
    const roleState = async () => (reads.push("state"), { target: 40, counted: 15, remaining: 25 });
    const notice = { ...fakeDeps({ inputs: [{ ...person("a"), kind: "followUp" }] }), roleState };
    const facts = await loadRunFacts(notice, scope, prompt("a"), new AbortController().signal);
    expect(runFactsText(facts)).toContain('{"target":40,"counted":15,"remaining":25}');
    const typed = { ...fakeDeps({ inputs: [person("a")] }), roleState };
    expect((await loadRunFacts(typed, scope, prompt("a"), new AbortController().signal)).roleState).toMatchObject({ counted: 15 });
    expect(reads).toEqual(["state", "state"]);
  });

  it("keeps a verified empty role directory distinct from a failed or unrequested read", async () => {
    const deps = fakeDeps({ inputs: [person("a")] });
    const read = () => loadRunFacts(deps, scope, prompt("a"), new AbortController().signal);
    const empty = await read();
    expect(empty.roles).toEqual([]);
    expect(runFactsText(empty)).toContain("Roles, from their records: no open role conversations in this scope.");
    deps.roleActivity = async () => {
      throw Error("directory offline");
    };
    const unavailable = await read();
    expect(unavailable.roles).toBeUndefined();
    expect(runFactsText(unavailable)).toContain("Could not be read this run: the roles' activity");
    expect(runFactsText(unavailable)).not.toContain("No open role conversations");
    expect(runFactsText({ kinds: [], waitingCards: [], unread: [] })).not.toContain(
      "No open role conversations",
    );
  });

  // Gate 5e7c736, lone-question-mark: the date written into the person's own message was read
  // as their question, and a lone "？" got the dates back. The date is a run fact.
  it("states the date and the week ahead as a run fact", () => {
    const text = runFactsText(
      { kinds: [], waitingCards: [], unread: [] },
      new Date("2026-11-29T13:00:00Z"),
    );
    expect(text).toMatch(/^<run_facts>\nCurrent date and time: Sunday, 2026-11-29T13:00:00Z/);
    expect(text).toContain("Tuesday 2026-12-01");
  });

  // Gate 5e7c736, first-words-en: the main chat had no connection fact and no read for one, and
  // said "nothing to set up", then "no sender", then "no Gmail needed".
  it("states the recruiter's calendar and how their emails go out, from the records", async () => {
    const none = fakeDeps({ inputs: [person("a")] });
    const facts = await loadRunFacts(none, scope, prompt("a"), new AbortController().signal);
    // Email goes only through the outreach mailbox (12-07): no Gmail state, and no route until one is set up.
    expect(facts.connections).toEqual({ calendar: false });
    const text = runFactsText(facts);
    expect(text).toContain("No outreach mailbox is recorded");
    expect(text).not.toContain("Gmail");
    expect(text).toContain(
      "Google Calendar: not connected (the Interview page shows a Connect calendar button).",
    );
    expect(text).toContain("Wording alone and proposed times can be prepared without connecting an account.");
    const connected = fakeDeps({
      inputs: [person("a")],
      mailboxes: 1,
      assignedName: "Older assignment",
      servers: [
        { endpoint: "https://calendarmcp.googleapis.com/mcp/v1", secretId: "s1" },
        { endpoint: "https://gmailmcp.googleapis.com/mcp/v1", secretId: null },
      ],
    });
    const after = await loadRunFacts(connected, scope, prompt("a"), new AbortController().signal);
    expect(after.connections).toEqual({ calendar: true, sendsFrom: "outreach_mailbox", senderName: "Sender" });
    expect(runFactsText(after)).not.toContain("Older assignment");
    const assigned = fakeDeps({ inputs: [person("a")], assignedName: "Assigned Sender" });
    const summary = runFactsText(await loadRunFacts(assigned, scope, prompt("a"), new AbortController().signal));
    expect(summary).toContain('Account default sender name: "Assigned Sender"');
    expect(summary).toContain("Role binding and delivery readiness are unverified");
    expect(summary).not.toContain("outreach.test");
    const addressOnly = fakeDeps({ inputs: [person("a")], assignedName: "assigned@outreach.test" });
    const privateFacts = await loadRunFacts(addressOnly, scope, prompt("a"), new AbortController().signal);
    expect(privateFacts.connections).toEqual({ calendar: false, sendsFrom: "outreach_mailbox" });
    expect(runFactsText(privateFacts)).not.toContain("outreach.test");
    expect(runFactsText(after)).toContain("Google Calendar: connected.");
    expect(runFactsText(facts)).not.toContain("连接日历");
    const other = await loadRunFacts(
      none,
      { ...scope, recruiting: false },
      prompt("a"),
      new AbortController().signal,
    );
    expect(other.connections).toBeUndefined();
  });

  it("says the facts could not be read when even the run's inputs cannot be", async () => {
    const deps = fakeDeps({});
    deps.prisma.sessionInput.findMany = (async () => {
      throw new Error("database down");
    }) as never;
    const message = await runFactsFor(deps, scope)(prompt("a"), new AbortController().signal, person("b"));
    expect(JSON.stringify(message)).not.toContain("This run started from:");
    expect(JSON.stringify(message)).toContain("could not be read");
    expect(JSON.stringify(message)).toContain("Current date and time:");
  });
});

it("grounds a new-mail wake in recruiter terms and leaves the full roster to an explicit chat request", async () => {
  const deps = fakeDeps({
    inputs: [
      {
        id: "a",
        kind: "followUp",
        trigger: "recruiting_checkin",
        messageId: null,
        payload: { internal: true, checkinReplyIds: ["one"] },
      },
    ],
  });
  const history = {
    scope: "role recruiter",
    earlierMessagesOmitted: false,
    messages: [
      {
        at: "2026-12-01",
        kind: "recruiter message",
        text: "Base salary is $180k to $220k.",
        textIsExcerpt: false,
      },
    ],
  };
  deps.readRecruiterMailHistory = vi.fn(async () => history);
  deps.readRoleMail = vi.fn(async () => null);
  const facts = await loadRunFacts(deps, scope, prompt("a"), new AbortController().signal);
  expect(facts.recruiterMailHistory).toEqual(history);
  expect(deps.readRoleMail).not.toHaveBeenCalled();
});

it("renders every item of the run-context list with the marker the stage check looks for", () => {
  // The list in run-context.json is what each run must carry (AGENTS.md standard 13); the stage
  // check finds each item by its marker, so a renamed heading here would hide a missing item.
  const role = {
    roleId: "r", threadId: "t", title: "Engineer", search: null, waitingOnRecruiter: false,
    hasSavedCandidates: true,
    progress: { requestId: null, counted: 0, target: null, remaining: null, stopped: false },
  };
  const text = runFactsText(
    {
      kinds: ["person"],
      waitingCards: ["Send 3 emails"],
      openQuestions: [{ id: "q", text: "Which first?", postedAt: new Date(0) }],
      roles: [role as unknown as RoleActivity],
      roleState: { counted: 3 },
      connections: { calendar: false } as never,
      recruiterWords: [{ at: new Date(0), text: "find 15" }],
      otherRoles: [{ id: "r2", title: "Staff Engineer" }],
      memory: "<memory>\nMemory files at the start of this run.\n</memory>",
      unread: [],
    },
    new Date(0),
  );
  const fromRunFacts = runContext.items.filter((item) => item.id !== "role details");
  expect(fromRunFacts.filter((item) => !text.includes(item.marker)).map((item) => item.id)).toEqual([]);
});

it("re-adds the state in brief after a compaction: every list item, the newest words, well under the hook cap", () => {
  // Stage 12-19: the full facts re-added after a compaction ran to 21.9 KB (a pasted JD, every
  // message, the memory files). After a compaction they come back in brief; details are one read away.
  const role = {
    roleId: "r", threadId: "t", title: "Engineer", search: null, waitingOnRecruiter: false,
    hasSavedCandidates: true,
    progress: { requestId: null, counted: 0, target: null, remaining: null, stopped: false },
  };
  const recruiterWords = [
    { at: new Date(0), text: `JD: ${"long job post line. ".repeat(400)}` },
    ...Array.from({ length: 60 }, (_, n) => ({ at: new Date(n * 60_000), text: `decision ${n}: ${"x".repeat(150)}` })),
    { at: new Date(9e6), text: "exclude Amazon and Meta" },
  ];
  const text = runFactsText(
    {
      kinds: ["person"],
      waitingCards: ["Send 3 emails"],
      roles: [role as unknown as RoleActivity],
      roleState: { counted: 3 },
      connections: { calendar: false } as never,
      recruiterWords,
      otherRoles: [{ id: "r2", title: "Staff Engineer" }],
      memory: `<memory>\nMemory files at the start of this run.\n${"m".repeat(5_000)}\n</memory>`,
      roleMail: { headers: [] } as never,
      afterCompaction: true,
      unread: [],
    },
    new Date(0),
  );
  const checked = runContext.items.filter((item) => item.id !== "role details" && item.when !== "present");
  expect(checked.filter((item) => !text.includes(item.marker)).map((item) => item.id)).toEqual([]);
  expect(text).toContain("exclude Amazon and Meta");
  expect(text).not.toContain("decision 0:");
  expect(text).toContain("Not repeated after the compaction, each one read away: this role's inbox headers, the memory files.");
  expect(text.length).toBeLessThan(7_000);
});
