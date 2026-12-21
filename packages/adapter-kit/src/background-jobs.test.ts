import { describe, expect, it, vi } from "vitest";
import {
  dispatchBackgroundJob,
  messagingDeliverJob,
  NOTIFICATION_RETRY_ATTEMPTS,
  notificationRetryJob,
  parseBackgroundJob,
  recruitingCandidateProfilesJob,
  recruitingCheckinStartJob,
  recruitingRecheckRejudgeJob,
} from "./background-jobs.js";
import type { BackgroundJobHandlers } from "./types.js";

const signal = new AbortController().signal;

function handlers(): BackgroundJobHandlers {
  return {
    "routine.wakeup": vi.fn(async () => undefined),
    "computer.update": vi.fn(async () => undefined),
    "computer.sleep": vi.fn(async () => undefined),
    "computer.control-expire": vi.fn(async () => undefined),
    "skill.teaching-expire": vi.fn(async () => undefined),
    "messaging.deliver": vi.fn(async () => undefined),
    "cloud_agent.poll": vi.fn(async () => undefined),
    "recruiting_checkin.start": vi.fn(async () => undefined),
    "recruiting_agent_run.wait": vi.fn(async () => undefined),
    "sending_mailbox.wait": vi.fn(async () => undefined),
    "email_lookup.wait": vi.fn(async () => undefined),
    "mailbox.order": vi.fn(async () => undefined),
    "recruiting_profile.project": vi.fn(async () => undefined),
    "recruiting_inbox.sent": vi.fn(async () => undefined),
    "recruiting_interviews.refresh": vi.fn(async () => undefined),
    "recruiting_contacts.build": vi.fn(async () => undefined),
    "recruiting_inbox.project": vi.fn(async () => undefined),
    "thread.reply_check": vi.fn(async () => undefined),
    "user_message.flag": vi.fn(async () => undefined),
    "admin_flag.missing_company_info": vi.fn(async () => undefined),
    "notification.retry": vi.fn(async () => undefined),
    "poll.close": vi.fn(async () => undefined),
    "discovery.warm": vi.fn(async () => undefined),
    "session.drive": vi.fn(async () => undefined),
    "recruiting_companies.read": vi.fn(async () => undefined),
    "recruiting_outreach.sync": vi.fn(async () => undefined),
    "recruiting_quick_search.run": vi.fn(async () => undefined),
    "recruiting_supplied_people.grade": vi.fn(async () => undefined),
    "recruiting_recheck.rejudge": vi.fn(async () => undefined),
    "session.cutover": vi.fn(async () => undefined),
  };
}

describe("background job contracts", () => {
  it("a new mail notice replaces the same thread's backed-off check-in", () => {
    const next = recruitingCheckinStartJob({ threadId: "role" });
    expect(next.replaceKey).toBe("recruiting_checkin.start:role");
    expect(next.keepExisting).toBeFalsy();
  });
  it("accepts only a canonical inbox receipt id, never caller scope or raw mail", async () => {
    const target = handlers();
    await dispatchBackgroundJob(
      target,
      "recruiting_inbox.project",
      { effectId: "receipt" },
      signal,
    );
    expect(target["recruiting_inbox.project"]).toHaveBeenCalledWith(
      { effectId: "receipt" },
      signal,
    );
    expect(() =>
      parseBackgroundJob("recruiting_inbox.project", { effectId: "receipt", userId: "other" }),
    ).toThrow();
    expect(() =>
      parseBackgroundJob("recruiting_inbox.project", { effectId: "receipt", mail: "private" }),
    ).toThrow();
  });
  it("accepts a bounded server-normalized live observation and rejects raw provider fields", async () => {
    const email = {
      id: "source:mail",
      sourceId: "source",
      sourceName: "Mail",
      providerMessageId: "mail",
      savedRead: null,
      sender: null,
      recipients: [],
      subject: "Saved",
      body: "Typed observation",
      snippet: false,
      date: null,
      url: null,
    };
    const observation = {
      threadId: "thread",
      roleId: "role",
      sourceId: "source",
      sourceRevision: 1,
      botId: "main",
      campaignId: "campaign",
      observedAt: "2026-10-23T00:00:00.000Z",
      emails: [email],
    };
    expect(parseBackgroundJob("recruiting_inbox.project", { observation }).payload).toEqual({
      observation,
    });
    expect(() =>
      parseBackgroundJob("recruiting_inbox.project", {
        observation: { ...observation, token: "credential" },
      }),
    ).toThrow();
    expect(() =>
      parseBackgroundJob("recruiting_inbox.project", {
        observation: { ...observation, emails: Array.from({ length: 101 }, () => email) },
      }),
    ).toThrow();
  });
  it("serializes a re-check batch with its own replacement in one of a few bounded queues", () => {
    const batch = {
      threadId: "role-thread",
      botId: "bot",
      roleId: "role",
      requirementsRevision: 3,
      automatic: true as const,
      candidateKeys: ["b", "a"],
    };
    // A running job's replacement is a new Graphile row; only a shared named queue keeps the
    // second paid read from starting beside the first.
    const first = recruitingRecheckRejudgeJob({ ...batch, runId: "op-1" });
    const again = recruitingRecheckRejudgeJob({ ...batch, runId: "op-2", candidateKeys: ["a", "b"] });
    expect(again.replaceKey).toBe(first.replaceKey);
    expect(first.queue).toMatch(/^recruiting_recheck:\d+$/);
    expect(again.queue).toBe(first.queue);
    const queues = new Set(
      Array.from({ length: 50 }, (_, index) =>
        recruitingRecheckRejudgeJob({ ...batch, runId: "op", candidateKeys: [`person-${index}`] }).queue,
      ),
    );
    expect(queues.size).toBeGreaterThan(4);
    for (const bucket of queues) expect(Number(bucket?.split(":")[1])).toBeLessThan(256);
  });
  it("queues only a candidate page reference and preserves an existing in-flight projection", async () => {
    const job = recruitingCandidateProfilesJob("page-effect-1");
    expect(job).toEqual({
      name: "recruiting_profile.project",
      payload: { pageEffectId: "page-effect-1" },
      replaceKey: "recruiting_profile.project:page-effect-1",
      keepExisting: true,
    });
    const target = handlers();
    await dispatchBackgroundJob(target, job.name, job.payload, signal);
    expect(target["recruiting_profile.project"]).toHaveBeenCalledWith(
      { pageEffectId: "page-effect-1" },
      signal,
    );
    expect(() => parseBackgroundJob(job.name, { pageEffectId: "" })).toThrow();
    expect(() =>
      parseBackgroundJob(job.name, {
        pageEffectId: "page-effect-1",
        profile: { photo: "https://example.test/private" },
      }),
    ).toThrow();
  });
  it("validates and dispatches messaging.deliver", async () => {
    const target = handlers();
    await dispatchBackgroundJob(target, "messaging.deliver", { runId: "run-1" }, signal);
    expect(target["messaging.deliver"]).toHaveBeenCalledWith({ runId: "run-1" }, signal);
    expect(messagingDeliverJob("run-1")).toEqual({
      name: "messaging.deliver",
      payload: { runId: "run-1" },
      replaceKey: "messaging.deliver:run-1",
    });
    expect(messagingDeliverJob()).toEqual({
      name: "messaging.deliver",
      payload: {},
      replaceKey: "messaging.deliver:drain",
    });
  });

  it("validates and dispatches a typed job", async () => {
    const target = handlers();
    const payload = { routineId: "routine-1", scheduledFor: "2026-08-15T12:00:00.000Z" };
    await dispatchBackgroundJob(target, "routine.wakeup", payload, signal);
    expect(target["routine.wakeup"]).toHaveBeenCalledWith(payload, signal);
  });

  it("validates and dispatches a control-expiry job", async () => {
    const target = handlers();
    const payload = { computerId: "computer-1", leaseId: "lease-1" };
    await dispatchBackgroundJob(target, "computer.control-expire", payload, signal);
    expect(target["computer.control-expire"]).toHaveBeenCalledWith(payload, signal);
  });
});

describe("notificationRetryJob", () => {
  it("retries a failed run notification a few times and dispatches it intact", async () => {
    const message = {
      kind: "completion" as const,
      title: "Main finished",
      body: "Found 12 people",
      botId: "bot-1",
      threadId: "thread-1",
    };
    const job = notificationRetryJob({ runId: "run-1", message }, new Date(0));
    expect(job).toMatchObject({
      replaceKey: "notification.retry:run-1:completion",
      maxAttempts: NOTIFICATION_RETRY_ATTEMPTS,
    });
    const handlers = { "notification.retry": vi.fn(async () => undefined) };
    await dispatchBackgroundJob(handlers as never, job.name, job.payload, signal);
    expect(handlers["notification.retry"]).toHaveBeenCalledWith(
      { runId: "run-1", message },
      signal,
    );
  });
});
