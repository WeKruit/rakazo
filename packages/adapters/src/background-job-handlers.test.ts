import type { PrismaClient } from "@rakazo/db";
import { describe, expect, it, vi } from "vitest";
import { afterSessionRun, createBackgroundJobHandlers } from "./background-job-handlers.js";
import { returnChildJob } from "./child-jobs.js";
import { createRunExecutor } from "./executor.js";
import { projectRecruitingCandidateProfiles } from "./recruiting/candidates/profiles.js";
import { projectRecruitingInboxJob } from "./recruiting-reads.js";

vi.mock("./recruiting-reads.js", async (original) => ({
  ...(await original<typeof import("./recruiting-reads.js")>()),
  projectRecruitingInboxJob: vi.fn(async () => undefined),
}));
vi.mock("./recruiting/candidates/profiles.js", () => ({
  projectRecruitingCandidateProfiles: vi.fn(async () => undefined),
}));
vi.mock("./child-jobs.js", () => ({ returnChildJob: vi.fn(async () => undefined) }));
vi.mock("./messaging/messaging-delivery.js", () => ({
  deliverMessagingOutbound: vi.fn(async () => undefined),
  mirrorMessagingOutbound: vi.fn(async () => undefined),
}));

const jobSignal = new AbortController().signal;

describe("afterSessionRun", () => {
  // Staging 3ae46e7c: a role's result reached Kruit only on the reconciler's next 30 s tick.
  it("returns a child job's result as soon as its run ends", async () => {
    const prisma = {
      run: { findFirst: vi.fn(async () => null) },
      routine: { findFirst: vi.fn(async () => null) },
    } as unknown as PrismaClient;
    const deps = { prisma, events: {}, jobs: {} } as Parameters<typeof afterSessionRun>[0];
    await afterSessionRun(deps, "run-1");
    expect(returnChildJob).toHaveBeenCalledWith(deps, "run-1");
  });
});

describe("session.drive", () => {
  it("runs a queued verification for only its original approval, without starting a new chat turn", async () => {
    const driveSession = vi.fn(async () => "released");
    const deps = { driveSession, sessionHostSignal: jobSignal } as unknown as Parameters<
      typeof createBackgroundJobHandlers
    >[0];
    await createBackgroundJobHandlers(deps)["session.drive"](
      { sessionId: "session", approvalEffectId: "approval" },
      jobSignal,
    );
    expect(driveSession).toHaveBeenCalledExactlyOnceWith("session", jobSignal, "approval");
  });
  // With no queue lock, an input that lands while the owner releases an idle session finds the
  // lease still held; the releasing job drives it rather than leaving it for the reconciler.
  it("drives the session again when an input arrived while it was released", async () => {
    const findMany = vi
      .fn()
      .mockResolvedValueOnce([{ id: "input-1" }])
      .mockResolvedValueOnce([]);
    const driveSession = vi.fn(async () => "released" as const);
    const deps = {
      prisma: { sessionInput: { findMany } },
      events: {},
      driveSession,
      sessionHostSignal: new AbortController().signal,
    } as unknown as Parameters<typeof createBackgroundJobHandlers>[0];
    await createBackgroundJobHandlers(deps)["session.drive"]({ sessionId: "s1" }, jobSignal);
    expect(driveSession).toHaveBeenCalledTimes(2);
  });

  it("stops when another worker owns the session", async () => {
    const findMany = vi.fn(async () => [{ id: "input-1" }]);
    const driveSession = vi.fn(async () => "not_owner" as const);
    const deps = {
      prisma: { sessionInput: { findMany } },
      events: {},
      driveSession,
      sessionHostSignal: new AbortController().signal,
    } as unknown as Parameters<typeof createBackgroundJobHandlers>[0];
    await createBackgroundJobHandlers(deps)["session.drive"]({ sessionId: "s1" }, jobSignal);
    expect(driveSession).toHaveBeenCalledTimes(1);
    expect(findMany).not.toHaveBeenCalled();
  });
});

describe("createBackgroundJobHandlers", () => {
  it("registers canonical inbox projection and retains Graphile retry on a transient failure", async () => {
    const deps = { prisma: {}, events: {} } as Parameters<typeof createBackgroundJobHandlers>[0];
    const handlers = createBackgroundJobHandlers(deps);
    const payload = { effectId: "mail-receipt" };
    await handlers["recruiting_inbox.project"](payload, jobSignal);
    expect(projectRecruitingInboxJob).toHaveBeenCalledWith(
      { prisma: deps.prisma, events: deps.events },
      payload,
    );
    vi.mocked(projectRecruitingInboxJob).mockRejectedValueOnce(new Error("database busy"));
    await expect(handlers["recruiting_inbox.project"](payload, jobSignal)).rejects.toThrow(
      "database busy",
    );
  });
  it("registers saved-profile projection with the existing worker and lets queue failures retry", async () => {
    const deps = { prisma: {}, events: {} } as Parameters<typeof createBackgroundJobHandlers>[0];
    const handlers = createBackgroundJobHandlers(deps);
    const payload = { pageEffectId: "page-effect-1" };
    await handlers["recruiting_profile.project"](payload, jobSignal);
    expect(projectRecruitingCandidateProfiles).toHaveBeenCalledWith(
      { prisma: deps.prisma, events: deps.events },
      payload,
    );
    vi.mocked(projectRecruitingCandidateProfiles).mockRejectedValueOnce(new Error("database busy"));
    await expect(handlers["recruiting_profile.project"](payload, jobSignal)).rejects.toThrow(
      "database busy",
    );
  });

  it("resolves the deployment model when no user credential is configured", async () => {
    const prisma = {
      spaceModelPreference: { findFirst: vi.fn(async () => null) },
      userModelCredential: { findFirst: vi.fn(async () => null) },
      deploymentSettings: { findUnique: vi.fn(async () => null) },
    } as unknown as PrismaClient;
    const executor = createRunExecutor({
      prisma,
      deploymentModelKey: "deployment-key",
      deploymentModelConfigured: true,
    } as Parameters<typeof createRunExecutor>[0]);

    await expect(
      executor.resolveModel({ userId: "user-1", spaceId: "workspace-1" }),
    ).resolves.toEqual({
      provider: "openrouter",
      id: "openai/gpt-6-luna",
      apiKey: "deployment-key",
      baseUrl: undefined,
      thinkingLevel: null,
      oauth: undefined,
    });
  });

  it("preserves a configured local model when resolving background compaction", async () => {
    const prisma = {
      spaceModelPreference: { findFirst: vi.fn(async () => null) },
      userModelCredential: { findFirst: vi.fn(async () => null) },
      deploymentSettings: {
        findUnique: vi.fn(async () => ({
          defaultModelProvider: "local",
          defaultModelId: "qwen3:4b",
        })),
      },
    } as unknown as PrismaClient;
    const executor = createRunExecutor({
      prisma,
    } as Parameters<typeof createRunExecutor>[0]);

    await expect(
      executor.resolveModel({ userId: "user-1", spaceId: "workspace-1" }),
    ).resolves.toEqual({
      provider: "local",
      id: "qwen3:4b",
      apiKey: undefined,
      baseUrl: undefined,
      thinkingLevel: null,
      oauth: undefined,
    });
  });
});
