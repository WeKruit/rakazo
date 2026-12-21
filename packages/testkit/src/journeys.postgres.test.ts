import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  ComposioEmulator,
  createScheduleFromTool,
  DesktopSandboxProvider,
  FakeSandboxProvider,
  ManagedSandboxEmulator,
  toComputerRef,
} from "@rakazo/adapters";
import { ACTIVE_RUN_STATUSES, ONCE_ROUTINE_CRON } from "@rakazo/core";
import { createThreadMessage, RunHistoryWriteError } from "@rakazo/db"
import { appendEvent, createThreadEvents } from "@rakazo/domain/conversations";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { createApp } from "../../../apps/api/src/app.ts";
import type { BotIntroHarness } from "./bot-intro.js";
import { waitForBotIntro, waitForBotIntroFromCreate } from "./bot-intro.js";
import type { DeploymentOwnerHarness } from "./deployment-owner.js";
import { makeDeploymentOwner } from "./deployment-owner.js";
import { sessionCookieHeader } from "./index.js";
import {
  askCity,
  byProgress,
  call,
  callId,
  cityAsk,
  crmAsk,
  DESTINATION_WRITE,
  destinationNote,
  keepWorking,
  keepWorkingAsk,
  lastToolResult,
  loginSkipped,
  reply,
  sees,
  signInAsk,
  signInTakeover,
  writes,
  wroteNote,
} from "./journey-steps.js";
import type { ModelEmulatorStep } from "./model-emulator.js";
import { startModelEmulator } from "./model-emulator.js";
import type { ThreadSent } from "./sent-run.js";
import { runOfSend } from "./sent-run.js";

type App = { request: (input: string, init?: RequestInit) => Promise<Response> };
process.env.WAKEUP_DRIVER = "memory";
process.env.SANDBOX_PROVIDER = "fake";

const hasDb = process.env.VERIFY_DATABASE === "1" && Boolean(process.env.DATABASE_URL);
const describeJourneys = hasDb ? describe : describe.skip;
let botIntroHarness: (BotIntroHarness & DeploymentOwnerHarness) | undefined;
type Model = Awaited<ReturnType<typeof startModelEmulator>>;
/** Each account's model: a model emulator holding the turns its scenario scripts (pi-offline). */
const models = new Map<string, Model>();

describeJourneys("required product journeys", () => {
  let app: App;
  let stop: () => Promise<void>;
  let prisma: Awaited<ReturnType<typeof createApp>>["prisma"];
  let connector: Awaited<ReturnType<typeof createApp>>["connector"];
  let executor: Awaited<ReturnType<typeof createApp>>["executor"];
  let jobs: Awaited<ReturnType<typeof createApp>>["jobs"];
  let sandbox: Awaited<ReturnType<typeof createApp>>["sandbox"];
  const stamp = Date.now();
  const dataDir = mkdtempSync(path.join(tmpdir(), "rakazo-journey-"));

  async function sendAndWait(app: App, cookie: string, botId: string, text: string) {
    const runId = await sendRun(app, cookie, botId, { text });
    let terminal: { status: string; error: string | null } | null = null;
    await waitForDatabase(async () => {
      terminal = await prisma.run.findUnique({
        where: { id: runId },
        select: { status: true, error: true },
      });
      return Boolean(terminal && ["completed", "failed", "cancelled"].includes(terminal.status));
    });
    if (!terminal) throw new Error(`run ${runId} was not found after completion`);
    if (terminal.status !== "completed") {
      throw new Error(
        `run ${runId} ended ${terminal.status}: ${terminal.error ?? "unknown error"}`,
      );
    }
    return {
      ...(await rpc<Snap>(app, cookie, "threads/get", { botId })),
      run: { id: runId, status: terminal.status },
    };
  }

  /** Sends to a group and waits until each member's session has taken it and its run is over. */
  async function sendGroupAndWait(
    app: App,
    cookie: string,
    groupId: string,
    text: string,
    mentioned: string[] = [],
  ) {
    const sent = await rpc<ThreadSent>(app, cookie, "threads/send", {
      groupId,
      text,
      ...(mentioned.length ? { mentions: chips(mentioned) } : {}),
    });
    await settledGroup(groupId);
    return { sent, snap: await rpc<Snap>(app, cookie, "threads/get", { groupId }) };
  }

  async function settledGroup(groupId: string) {
    const members = await prisma.chatGroupMember.findMany({
      where: { groupId },
      select: { botId: true },
    });
    for (const member of members) await settled(member.botId);
  }

  /** The run a bot's session started for a message sent to a group. */
  async function groupRunOf(groupId: string, sent: ThreadSent, botId: string) {
    let runId: string | undefined;
    await waitForDatabase(async () => {
      const message = await prisma.message.findFirst({
        where: { thread: { groupId }, seq: sent.seq, role: "user" },
        select: { id: true },
      });
      if (!message) return false;
      runId = (
        await prisma.run.findFirst({
          where: { sourceMessageId: message.id, botId },
          select: { id: true },
        })
      )?.id;
      return Boolean(runId);
    });
    return runId!;
  }

  /** The run a routine wake started for this bot in this thread. */
  async function routineRunIn(botId: string, threadId: string) {
    let run: { id: string; threadId: string; routineId: string | null } | null = null;
    await waitForDatabase(async () => {
      run = await prisma.run.findFirst({
        where: { botId, threadId, trigger: "routine" },
        select: { id: true, threadId: true, routineId: true },
      });
      return Boolean(run);
    });
    return run!;
  }

  /** How many times this routine's firing was recorded in this thread. */
  async function firedIn(threadId: string, routineId: string) {
    return prisma.event.count({
      where: {
        threadId,
        type: "routine.fired",
        payload: { path: ["routineId"], equals: routineId },
      },
    });
  }

  beforeAll(async () => {
    const { createApp } = await import("../../../apps/api/src/app.ts");
    const handles = await createApp({
      databaseUrl: process.env.DATABASE_URL!,
      dataDir,
      sandboxProvider: "fake",
      agentRuntime: "pi",
      composio: new ComposioEmulator(),
    });
    app = handles.app;
    stop = handles.stop;
    prisma = handles.prisma;
    connector = handles.connector;
    executor = handles.executor;
    jobs = handles.jobs;
    sandbox = handles.sandbox;
    botIntroHarness = handles;
  });

  afterEach(async () => {
    // Every scripted model turn was taken, and no request went unanswered.
    const opened = [...models.values()];
    models.clear();
    try {
      for (const model of opened) {
        model.assertComplete();
      }
    } finally {
      await Promise.all(opened.map((model) => model.close()));
    }
  });

  afterAll(async () => {
    await stop?.();
  });

  it("computer updates preserve the workspace and reserve the shared computer until completion", async () => {
    const cookie = await signup(app, `maintenance-${stamp}@rakazo.test`, "Maintenance");
    const outsider = await signup(app, `maintenance-other-${stamp}@rakazo.test`, "Other workspace");
    await owner(`maintenance-${stamp}@rakazo.test`);
    const bot = await rpc<Bot>(app, cookie, "bots/create", {
      name: "Writer",
      title: "Writer",
      description: "Writes files",
      instructions: "Write files.",
    });
    await waitForDatabase(
      async () =>
        (await prisma.run.count({
          where: { botId: bot.id, status: { in: [...ACTIVE_RUN_STATUSES] } },
        })) === 0,
    );
    await rpc(app, cookie, "computer/boot", { botId: bot.id });
    const original = await prisma.bot.findUniqueOrThrow({
      where: { id: bot.id },
      include: { computer: true },
    });
    const ctx = {
      operationId: "fixture",
      traceId: "fixture",
      spaceId: original.spaceId,
      userId: original.userId,
      botId: bot.id,
      signal: new AbortController().signal,
    };
    await sandbox.writeFile(
      toComputerRef(original.computer!),
      { path: "notes.txt", content: new TextEncoder().encode("durable work") },
      ctx,
    );
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const destroyed = vi.spyOn(sandbox, "destroy");
    const exportWorkspace = sandbox.exportWorkspace.bind(sandbox);
    const spy = vi
      .spyOn(sandbox, "exportWorkspace")
      .mockImplementation(async function* (ref, context) {
        await gate;
        yield* exportWorkspace(ref, context);
      });
    try {
      const update = await rpc<{ id: string }>(app, cookie, "computer/update", { botId: bot.id });
      await waitForDatabase(
        async () =>
          (await prisma.computerUpdate.findUniqueOrThrow({ where: { id: update.id } })).stage ===
          "saving",
      );
      expect(await rpc(app, outsider, "computer/updates")).toEqual([]);
      const duplicate = await app.request("/rpc/computer/update", {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: cookie },
        body: JSON.stringify({ json: { botId: bot.id } }),
      });
      expect(duplicate.status).toBe(409);
      const stopped = await app.request("/rpc/computer/stop", {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: cookie },
        body: JSON.stringify({ json: { botId: bot.id } }),
      });
      expect(stopped.status).toBe(409);
      const switched = await app.request("/rpc/bots/setComputer", {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: cookie },
        body: JSON.stringify({ json: { botId: bot.id, mode: "dedicated" } }),
      });
      expect(switched.status).toBe(409);
      release();
      await waitForDatabase(
        async () =>
          (await prisma.computerUpdate.findUniqueOrThrow({ where: { id: update.id } })).status ===
          "completed",
      );
      const replacement = await prisma.computer.findUniqueOrThrow({
        where: { id: original.computerId! },
      });
      expect(replacement.maintenanceId).toBeNull();
      expect(destroyed).toHaveBeenCalledWith(
        expect.objectContaining({ providerRef: original.computer!.providerRef }),
        expect.anything(),
      );
      expect(
        new TextDecoder().decode(
          await sandbox.readFile(toComputerRef(replacement), "notes.txt", ctx),
        ),
      ).toBe("durable work");
    } finally {
      release();
      spy.mockRestore();
      destroyed.mockRestore();
    }
  });

  it("updating a computer the user has taken over hands control back first", async () => {
    const cookie = await signup(app, `maintenance-control-${stamp}@rakazo.test`, "Maintenance");
    const bot = await rpc<Bot>(app, cookie, "bots/create", {
      name: "Shell user",
      title: "Shell user",
      description: "Uses the shell",
      instructions: "Help.",
    });
    await waitForDatabase(
      async () =>
        (await prisma.run.count({
          where: { botId: bot.id, status: { in: [...ACTIVE_RUN_STATUSES] } },
        })) === 0,
    );
    await rpc(app, cookie, "computer/boot", { botId: bot.id });
    // Opening the Shell tab holds a user takeover with no run waiting on it.
    await rpc(app, cookie, "computer/takeover", { botId: bot.id });
    const update = await rpc<{ id: string }>(app, cookie, "computer/update", { botId: bot.id });
    await waitForDatabase(
      async () =>
        (await prisma.computerUpdate.findUniqueOrThrow({ where: { id: update.id } })).status ===
        "completed",
    );
    const computer = await prisma.computer.findFirstOrThrow({
      where: { bots: { some: { id: bot.id } } },
    });
    expect(computer.controlHolder).not.toBe("user");
    expect(computer.controlLeaseId).toBeNull();
  });

  it("recovering a computer the user has taken over hands control back first", async () => {
    const cookie = await signup(app, `maintenance-recover-${stamp}@rakazo.test`, "Maintenance");
    const bot = await rpc<Bot>(app, cookie, "bots/create", {
      name: "Shell user",
      title: "Shell user",
      description: "Uses the shell",
      instructions: "Help.",
    });
    await waitForDatabase(
      async () =>
        (await prisma.run.count({
          where: { botId: bot.id, status: { in: [...ACTIVE_RUN_STATUSES] } },
        })) === 0,
    );
    await rpc(app, cookie, "computer/boot", { botId: bot.id });
    await rpc(app, cookie, "computer/takeover", { botId: bot.id });
    const update = await rpc<{ id: string }>(app, cookie, "computer/recover", { botId: bot.id });
    await waitForDatabase(
      async () =>
        (await prisma.computerUpdate.findUniqueOrThrow({ where: { id: update.id } })).status ===
        "completed",
    );
    const computer = await prisma.computer.findFirstOrThrow({
      where: { bots: { some: { id: bot.id } } },
    });
    expect(computer.controlHolder).not.toBe("user");
    expect(computer.controlLeaseId).toBeNull();
  });

  it("resetting a computer the user has taken over hands control back first", async () => {
    const cookie = await signup(app, `maintenance-reset-${stamp}@rakazo.test`, "Maintenance");
    const bot = await rpc<Bot>(app, cookie, "bots/create", {
      name: "Shell user",
      title: "Shell user",
      description: "Uses the shell",
      instructions: "Help.",
    });
    await waitForDatabase(
      async () =>
        (await prisma.run.count({
          where: { botId: bot.id, status: { in: [...ACTIVE_RUN_STATUSES] } },
        })) === 0,
    );
    await rpc(app, cookie, "computer/boot", { botId: bot.id });
    await rpc(app, cookie, "computer/takeover", { botId: bot.id });
    await rpc(app, cookie, "computer/reset", { botId: bot.id });
    const computer = await prisma.computer.findFirstOrThrow({
      where: { bots: { some: { id: bot.id } } },
    });
    expect(computer.controlHolder).not.toBe("user");
    expect(computer.controlLeaseId).toBeNull();
  });

  it("maintenance leaves a run waiting on control", async () => {
    const cookie = await signup(app, `maintenance-waiting-${stamp}@rakazo.test`, "Maintenance", [
      signInTakeover,
    ]);
    const bot = await rpc<Bot>(app, cookie, "bots/create", {
      name: "Chief",
      title: "",
      description: "",
      instructions: "",
      notifyOnFinish: true,
    });
    await rpc(app, cookie, "threads/send", {
      botId: bot.id,
      text: signInAsk,
    });
    const waiting = await waitFor(
      app,
      cookie,
      bot.id,
      (snap) => snap.run?.status === "waiting_takeover",
    );
    await rpc(app, cookie, "computer/boot", { botId: bot.id });
    await rpc(app, cookie, "computer/takeover", { botId: bot.id });
    const runId = waiting.run?.id;
    if (!runId) throw new Error("waiting run missing");
    await waitForDatabase(async () => {
      const computer = await prisma.computer.findFirstOrThrow({
        where: { bots: { some: { id: bot.id } } },
      });
      return computer.controlHolder === "user" && computer.controlRunId === runId;
    });

    for (const proc of ["computer/update", "computer/recover", "computer/reset"] as const) {
      const response = await raw(app, cookie, proc, { botId: bot.id });
      expect(response.status).toBe(409);
    }

    const run = await prisma.run.findUniqueOrThrow({ where: { id: runId } });
    expect(run.status).toBe("waiting_takeover");
    const computer = await prisma.computer.findFirstOrThrow({
      where: { bots: { some: { id: bot.id } } },
    });
    expect(computer.controlHolder).toBe("user");
    expect(computer.controlLeaseId).not.toBeNull();
    expect(computer.controlRunId).toBe(runId);
    expect(
      await prisma.computerUpdate.count({
        where: { botId: bot.id, status: { in: ["queued", "running", "completed"] } },
      }),
    ).toBe(0);
  });

  it("1+2: users are isolated and workspace bots share the Team Computer", async () => {
    const isolationAsk = "write a file in your home called notes/result.txt that says isolation-ok";
    const rememberAsk = "remember that coder prefers rust";
    const ada = await signup(app, `ada-j-${stamp}@rakazo.test`, "Ada Journey", [
      ...writes("notes/result.txt", "isolation-ok\n", isolationAsk),
      call(
        "memory",
        {
          command: "create",
          path: "/memories/agent/preferences.md",
          file_text: "- coder prefers rust\n",
          expectedRevision: 0,
        },
        sees(rememberAsk),
      ),
      reply("Noted: you prefer Rust.", (request) =>
        expect(lastToolResult(request)).toMatchObject({ ok: true }),
      ),
    ]);
    const bob = await signup(app, `bob-j-${stamp}@rakazo.test`, "Bob Journey");
    await owner(`ada-j-${stamp}@rakazo.test`);

    const adaMe = await rpc<Me>(app, ada, "me");
    const bobMe = await rpc<Me>(app, bob, "me");
    expect(adaMe.spaceId).not.toBe(bobMe.spaceId);

    const chief = await rpc<Bot>(app, ada, "bots/create", {
      name: "Chief",
      title: "Chief of staff",
      description: "Keeps work moving",
      instructions: "",
      notifyOnFinish: true,
    });
    const coder = await rpc<Bot>(app, ada, "bots/create", {
      name: "Coder",
      title: "Engineer",
      description: "Writes code",
      instructions: "",
      notifyOnFinish: true,
    });
    await owner(`bob-j-${stamp}@rakazo.test`);
    const bobBot = await rpc<Bot>(app, bob, "bots/create", {
      name: "Chief",
      title: "Chief of staff",
      description: "Bob's bot",
      instructions: "",
      notifyOnFinish: true,
    });
    await owner(`ada-j-${stamp}@rakazo.test`);
    const [chiefRecord, coderRecord, bobRecord] = await Promise.all(
      [chief.id, coder.id, bobBot.id].map((id) =>
        prisma.bot.findUniqueOrThrow({ where: { id }, include: { computer: true } }),
      ),
    );
    expect(chief.computerMode).toBe("team");
    expect(coder.computerMode).toBe("team");
    expect(chiefRecord.computerId).toBe(coderRecord.computerId);
    expect(chiefRecord.computerId).not.toBe(bobRecord.computerId);

    const bobList = await rpc<Bot[]>(app, bob, "bots/list");
    expect(bobList.map((b) => b.id)).not.toContain(chief.id);
    const forbidden = await raw(app, bob, "bots/get", { botId: chief.id });
    expect(forbidden.status).toBeGreaterThanOrEqual(400);

    const pinned = await rpc<Bot>(app, ada, "bots/update", { botId: coder.id, pinned: true });
    expect(pinned.pinned).toBe(true);
    const [section, concurrentSection] = await Promise.all([
      rpc<{ id: string; name: string }>(app, ada, "botSections/create", {
        botId: chief.id,
        name: "Planning",
      }),
      rpc<{ id: string; name: string }>(app, ada, "botSections/create", {
        botId: coder.id,
        name: "Planning",
      }),
    ]);
    expect(section.name).toBe("Planning");
    expect(concurrentSection.id).toBe(section.id);
    expect(await rpc<Array<{ id: string }>>(app, ada, "botSections/list")).toEqual([
      expect.objectContaining({ id: section.id }),
    ]);
    expect(
      (await rpc<Bot[]>(app, ada, "bots/list")).find((bot) => bot.id === chief.id)?.sectionId,
    ).toBe(section.id);
    expect(
      (await rpc<Bot[]>(app, ada, "bots/list")).find((bot) => bot.id === coder.id)?.sectionId,
    ).toBe(section.id);
    const foreignSection = await raw(app, bob, "bots/update", {
      botId: bobBot.id,
      sectionId: section.id,
    });
    expect(foreignSection.status).toBeGreaterThanOrEqual(400);
    expect(await rpc<unknown[]>(app, bob, "botSections/list")).toEqual([]);
    const renamed = await rpc<{ id: string; name: string }>(app, ada, "botSections/update", {
      sectionId: section.id,
      name: "Delivery",
    });
    expect(renamed).toMatchObject({ id: section.id, name: "Delivery" });
    expect(await rpc<Array<{ id: string; name: string }>>(app, ada, "botSections/list")).toEqual([
      expect.objectContaining({ id: section.id, name: "Delivery" }),
    ]);
    await rpc<{ id: string; name: string }>(app, ada, "botSections/create", {
      botId: coder.id,
      name: "Archive",
    });
    const renameClash = await raw(app, ada, "botSections/update", {
      sectionId: section.id,
      name: "Archive",
    });
    expect(renameClash.status).toBe(409);
    const foreignRename = await raw(app, bob, "botSections/update", {
      sectionId: section.id,
      name: "Stolen",
    });
    expect(foreignRename.status).toBeGreaterThanOrEqual(400);
    expect(await rpc<Array<{ id: string; name: string }>>(app, ada, "botSections/list")).toEqual(
      expect.arrayContaining([expect.objectContaining({ id: section.id, name: "Delivery" })]),
    );
    const duplicate = await rpc<Bot>(app, ada, "bots/duplicate", { botId: chief.id });
    expect(duplicate).toMatchObject({
      name: "Chief copy",
      title: chief.title,
      description: chief.description,
      instructions: chief.instructions,
      notifyOnFinish: chief.notifyOnFinish,
      color: chief.color,
      pinned: false,
      sectionId: null,
      unread: false,
    });
    expect(duplicate.id).not.toBe(chief.id);
    expect((await rpc<Bot[]>(app, ada, "bots/list"))[0]?.id).toBe(coder.id);

    await sendAndWait(app, ada, chief.id, isolationAsk);
    expect(
      (await rpc<Bot[]>(app, ada, "bots/list")).find((bot) => bot.id === chief.id)?.unread,
    ).toBe(true);
    await rpc(app, ada, "threads/markRead", { botId: chief.id });
    expect(
      (await rpc<Bot[]>(app, ada, "bots/list")).find((bot) => bot.id === chief.id)?.unread,
    ).toBe(false);
    await rpc(app, ada, "threads/markUnread", { botId: chief.id });
    expect(
      (await rpc<Bot[]>(app, ada, "bots/list")).find((bot) => bot.id === chief.id)?.unread,
    ).toBe(true);
    await sendAndWait(app, ada, coder.id, rememberAsk);

    const chiefFile = await rpc<{ path: string; content: string }>(app, ada, "computer/readFile", {
      botId: chief.id,
      path: "notes/result.txt",
    });
    expect(chiefFile.content).toContain("isolation-ok");
    const computer = await rpc<{ state: string }>(app, ada, "computer/status", { botId: chief.id });
    expect(computer.state).toBe("running");
    await rpc(app, ada, "computer/stop", { botId: chief.id });
    const persisted = await rpc<{ content: string }>(app, ada, "computer/readFile", {
      botId: chief.id,
      path: "notes/result.txt",
    });
    expect(persisted.content).toContain("isolation-ok");
    const coderMem = await rpc<Array<{ content: string }>>(app, ada, "memory/list", {
      botId: coder.id,
    });
    expect(coderMem.some((m) => m.content.toLowerCase().includes("rust"))).toBe(true);
    const dedicated = await rpc<Bot>(app, ada, "bots/setComputer", {
      botId: coder.id,
      mode: "dedicated",
    });
    expect(dedicated.computerMode).toBe("dedicated");
    const dedicatedRecord = await prisma.bot.findUniqueOrThrow({
      where: { id: coder.id },
      include: { computer: true },
    });
    expect(dedicatedRecord.computerId).not.toBe(chiefRecord.computerId);
    await rpc<Bot>(app, ada, "bots/setComputer", { botId: coder.id, mode: "team" });
    const backOnTeam = await prisma.bot.findUniqueOrThrow({ where: { id: coder.id } });
    expect(backOnTeam.computerId).toBe(chiefRecord.computerId);
    await rpc<Bot>(app, ada, "bots/setComputer", { botId: coder.id, mode: "dedicated" });
    const reusedDedicated = await prisma.bot.findUniqueOrThrow({ where: { id: coder.id } });
    expect(reusedDedicated.computerId).toBe(dedicatedRecord.computerId);
    expect(bobBot.id).not.toBe(chief.id);
  });

  it("clears a conversation without removing the bot, computer, memory, or routines", async () => {
    const keptAsk = "write a file in your home called notes/result.txt that says kept-after-clear";
    const afterAsk =
      "write a file in your home called notes/after-clear.txt that says hello-after-clear";
    const cookie = await signup(app, `clear-j-${stamp}@rakazo.test`, "Clear Journey", [
      ...writes("notes/result.txt", "kept-after-clear\n", keptAsk),
      ...writes("notes/after-clear.txt", "hello-after-clear\n", afterAsk),
    ]);
    const bot = await rpc<Bot>(app, cookie, "bots/create", {
      name: "Keeper",
      title: "Keeps its setup",
      description: "",
      instructions: "",
      notifyOnFinish: true,
    });
    await sendAndWait(app, cookie, bot.id, keptAsk);
    const memories = await rpc<Array<{ id: string; revision: number }>>(
      app,
      cookie,
      "memory/list",
      {
        botId: bot.id,
      },
    );
    await rpc(app, cookie, "memory/update", {
      documentId: memories[0]!.id,
      expectedRevision: memories[0]!.revision,
      content: "# Keeper\n\nRemember this after clearing.",
    });
    const routine = await rpc<{ id: string }>(app, cookie, "routines/create", {
      botId: bot.id,
      name: "Kept routine",
      prompt: "Check in",
      crons: ["0 9 * * 1"],
      timezone: "UTC",
      notify: false,
      active: false,
    });
    const thread = await prisma.thread.findUniqueOrThrow({ where: { botId: bot.id } });
    const run = await prisma.run.create({
      data: {
        spaceId: thread.spaceId,
        userId: thread.userId,
        botId: bot.id,
        threadId: thread.id,
        status: "queued",
        trigger: "user",
      },
    });
    await prisma.thread.update({
      where: { id: thread.id },
      data: {
        historyCompactedUpToSeq: 0,
        historyCompactionSummary: "summary that must be invalidated",
        historyCompactionGeneration: 3,
      },
    });

    await rpc(app, cookie, "threads/clear", { botId: bot.id });

    const snap = await rpc<Snap>(app, cookie, "threads/get", { botId: bot.id });
    expect(snap.messages).toEqual([]);
    expect(snap.run).toBeNull();
    expect(await prisma.message.count({ where: { threadId: thread.id } })).toBe(0);
    expect(await prisma.event.findMany({ where: { threadId: thread.id } })).toMatchObject([
      { type: "thread.cleared" },
    ]);
    // The deleted messages all count as compacted, so compaction cannot summarize them and
    // recall cannot treat the fresh conversation as having uncompacted history.
    const clearedThread = await prisma.thread.findUniqueOrThrow({ where: { id: thread.id } });
    expect(clearedThread.historyCompactedUpToSeq).toBe(clearedThread.nextMessageSeq - 1);
    expect(clearedThread.historyCompactionSummary).toBeNull();
    expect(clearedThread.historyCompactionGeneration).toBe(4);
    expect(await prisma.run.findUniqueOrThrow({ where: { id: run.id } })).toMatchObject({
      status: "cancelled",
    });
    expect(
      (await rpc<Bot[]>(app, cookie, "bots/list")).find((item) => item.id === bot.id),
    ).toMatchObject({
      preview: "",
      unread: false,
    });
    expect(
      await rpc(app, cookie, "computer/readFile", { botId: bot.id, path: "notes/result.txt" }),
    ).toMatchObject({ content: expect.stringContaining("kept-after-clear") });
    expect(await rpc(app, cookie, "memory/list", { botId: bot.id })).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ content: expect.stringContaining("Remember this") }),
      ]),
    );
    expect(await rpc(app, cookie, "routines/list", { botId: bot.id })).toEqual(
      expect.arrayContaining([expect.objectContaining({ id: routine.id })]),
    );

    await expect(
      appendEvent(prisma, {
        spaceId: thread.spaceId,
        threadId: thread.id,
        botId: bot.id,
        type: "thread.progress",
        runId: run.id,
        payload: { text: "stale output after clear" },
      }),
    ).rejects.toThrow(RunHistoryWriteError);
    await expect(
      createThreadMessage(prisma, {
        threadId: thread.id,
        role: "bot",
        blocks: [{ kind: "text", text: "stale output after clear" }],
        runId: run.id,
      }),
    ).rejects.toThrow(RunHistoryWriteError);
    expect(await prisma.message.count({ where: { threadId: thread.id } })).toBe(0);
    expect(await prisma.event.findMany({ where: { threadId: thread.id } })).toMatchObject([
      { type: "thread.cleared" },
    ]);

    const after = await sendAndWait(app, cookie, bot.id, afterAsk);
    expect(after.messages.length).toBeGreaterThan(0);
    expect(await prisma.message.count({ where: { threadId: thread.id } })).toBeGreaterThan(0);
  });

  it("2b: two Team bots send at once on distinct screens", async () => {
    // Both bots run the same turn at once, so each request is answered by how far its own turn
    // has come rather than by arrival order.
    const screenTurn = () =>
      byProgress(
        () => ({ name: "computer_observe", arguments: {} }),
        () => ({
          name: "computer_act",
          arguments: { actions: [{ kind: "type", text: "desk" }], observe: true },
        }),
        "Typed on my screen.",
      );
    const cookie = await signup(app, `parallel-j-${stamp}@rakazo.test`, "Parallel", [
      ...Array.from({ length: 6 }, screenTurn),
    ]);
    // A model that sees images is offered the screen tools (models/connect supportsImages).
    await rpc(app, cookie, "models/connect", {
      ...models.get(cookie)!.connection,
      supportsImages: true,
    });
    const writer = await rpc<Bot>(app, cookie, "bots/create", {
      name: "Writer",
      title: "",
      description: "",
      instructions: "",
      notifyOnFinish: true,
    });
    const researcher = await rpc<Bot>(app, cookie, "bots/create", {
      name: "Researcher",
      title: "",
      description: "",
      instructions: "",
      notifyOnFinish: true,
    });
    // Both turns start on a cold Team Computer: one boots it and the other waits for that boot.
    const [writerSnap, researcherSnap] = await Promise.all([
      sendAndWait(app, cookie, writer.id, "observe your screen and type writer-desk"),
      sendAndWait(app, cookie, researcher.id, "observe your screen and type researcher-desk"),
    ]);
    expect(writerSnap.run?.status).toBe("completed");
    expect(researcherSnap.run?.status).toBe("completed");
    expect(
      (
        await rpc<{ busyBotName: string | null }>(app, cookie, "computer/status", {
          botId: writer.id,
        })
      ).busyBotName,
    ).toBeNull();
    expect(
      (
        await rpc<{ busyBotName: string | null }>(app, cookie, "computer/status", {
          botId: researcher.id,
        })
      ).busyBotName,
    ).toBeNull();
    const writerScreen = await rpc<{ url: string | null }>(app, cookie, "computer/screenUrl", {
      botId: writer.id,
    });
    const researcherScreen = await rpc<{ url: string | null }>(app, cookie, "computer/screenUrl", {
      botId: researcher.id,
    });
    expect(writerScreen.url).toContain(writer.id);
    expect(researcherScreen.url).toContain(researcher.id);
    expect(writerScreen.url).not.toBe(researcherScreen.url);
  });

  it("3: disconnect and reconnect from a cursor reconstructs the thread", async () => {
    const ask = "write a file in your home called notes/result.txt that says reconnect-ok";
    const cookie = await signup(app, `cursor-j-${stamp}@rakazo.test`, "Cursor", [
      ...writes("notes/result.txt", "reconnect-ok\n", ask),
    ]);
    const bot = await rpc<Bot>(app, cookie, "bots/create", {
      name: "Chief",
      title: "",
      description: "",
      instructions: "",
      notifyOnFinish: true,
    });
    await sendAndWait(app, cookie, bot.id, ask);
    const snap = await rpc<Snap>(app, cookie, "threads/get", { botId: bot.id });
    expect(snap.messages.map((m) => m.seq)).toEqual(
      [...snap.messages].map((m) => m.seq).sort((a, b) => a - b),
    );
    expect(snap.messages.some((m) => JSON.stringify(m.blocks).includes("reconnect-ok"))).toBe(true);
    const again = await rpc<Snap>(app, cookie, "threads/get", { botId: bot.id });
    expect(again.messages.length).toBe(snap.messages.length);
  });

  it("4: takeover login then resume without exposing credentials", async () => {
    const cookie = await signup(app, `takeover-j-${stamp}@rakazo.test`, "Takeover", [
      signInTakeover,
      reply("Signed in. The session stays on this computer.", sees("The user finished the login")),
    ]);
    const bot = await rpc<Bot>(app, cookie, "bots/create", {
      name: "Chief",
      title: "",
      description: "",
      instructions: "",
      notifyOnFinish: true,
    });
    await rpc(app, cookie, "threads/send", {
      botId: bot.id,
      text: signInAsk,
    });
    const waiting = await waitFor(
      app,
      cookie,
      bot.id,
      (snap) => snap.run?.status === "waiting_takeover",
    );
    expect(JSON.stringify(waiting.messages)).not.toMatch(/password|secret|token/i);
    await rpc(app, cookie, "computer/boot", { botId: bot.id });
    await rpc(app, cookie, "computer/takeover", { botId: bot.id });
    await rpc(app, cookie, "computer/release", { botId: bot.id });
    const done = await waitFor(
      app,
      cookie,
      bot.id,
      (snap) => !snap.run || ["completed", "failed", "cancelled"].includes(snap.run.status),
    );
    expect(JSON.stringify(done.messages).toLowerCase()).toMatch(/signed in|session/);
    expect(done.run?.status ?? "completed").not.toBe("waiting_takeover");

    const releaseEvents = await prisma.event.count({
      where: { botId: bot.id, type: "computer.takeover.released" },
    });
    await rpc(app, cookie, "computer/release", { botId: bot.id });
    expect(
      await prisma.event.count({
        where: { botId: bot.id, type: "computer.takeover.released" },
      }),
    ).toBe(releaseEvents);
  });

  it("4d: skipping takeover resumes without treating login as done", async () => {
    const cookie = await signup(app, `takeover-skip-j-${stamp}@rakazo.test`, "Skip Takeover", [
      signInTakeover,
      loginSkipped,
    ]);
    const bot = await rpc<Bot>(app, cookie, "bots/create", {
      name: "Chief",
      title: "",
      description: "",
      instructions: "",
      notifyOnFinish: true,
    });
    await rpc(app, cookie, "threads/send", {
      botId: bot.id,
      text: signInAsk,
    });
    const waiting = await waitFor(
      app,
      cookie,
      bot.id,
      (snap) => snap.run?.status === "waiting_takeover",
    );
    await rpc(app, cookie, "computer/boot", { botId: bot.id });
    await rpc(app, cookie, "computer/takeover", { botId: bot.id });
    await rpc(app, cookie, "computer/release", { botId: bot.id, reason: "skipped" });
    const done = await waitFor(
      app,
      cookie,
      bot.id,
      (snap) => !snap.run || ["completed", "failed", "cancelled"].includes(snap.run.status),
    );
    expect(JSON.stringify(done.messages).toLowerCase()).toMatch(/skipped/);
    expect(JSON.stringify(done.messages).toLowerCase()).not.toMatch(/signed in/);
    expect(done.run?.status ?? "completed").not.toBe("waiting_takeover");
    const released = await prisma.event.findFirst({
      where: { botId: bot.id, type: "computer.takeover.released" },
      orderBy: { createdAt: "desc" },
    });
    expect(released).toMatchObject({
      runId: waiting.run?.id,
      payload: { reason: "skipped" },
    });
  });

  it("4b: an expired takeover denies input and reconciles API and database state", async () => {
    const previousTakeoverTtl = process.env.COMPUTER_TAKEOVER_TTL_MS;
    process.env.COMPUTER_TAKEOVER_TTL_MS = "1000";
    try {
      const cookie = await signup(app, `takeover-expiry-j-${stamp}@rakazo.test`, "Expiry", [
        signInTakeover,
        loginSkipped,
      ]);
      const bot = await rpc<Bot>(app, cookie, "bots/create", {
        name: "Chief",
        title: "",
        description: "",
        instructions: "",
        notifyOnFinish: true,
      });
      await rpc(app, cookie, "threads/send", {
        botId: bot.id,
        text: signInAsk,
      });
      const waiting = await waitFor(
        app,
        cookie,
        bot.id,
        (snap) => snap.run?.status === "waiting_takeover",
      );
      await rpc(app, cookie, "computer/boot", { botId: bot.id });
      const lease = await rpc<{ leaseId: string; expiresAt: string }>(
        app,
        cookie,
        "computer/takeover",
        { botId: bot.id },
      );
      expect(new Date(lease.expiresAt).getTime() - Date.now()).toBeLessThanOrEqual(1000);
      expect(
        (await rpc<{ url: string | null }>(app, cookie, "computer/screenUrl", { botId: bot.id }))
          .url,
      ).toContain("view_only=false");
      await rpc(app, cookie, "computer/input", {
        botId: bot.id,
        kind: "key",
        payload: { key: "a" },
      });

      await waitForDatabase(async () => {
        const storedBot = await prisma.bot.findUniqueOrThrow({
          where: { id: bot.id },
          include: { computer: true },
        });
        const computer = storedBot.computer!;
        return computer.controlLeaseId === null && computer.controlHolder === "none";
      });

      expect(
        (await rpc<{ controlHolder: string }>(app, cookie, "computer/status", { botId: bot.id }))
          .controlHolder,
      ).toBe("none");
      expect(
        (await rpc<{ url: string | null }>(app, cookie, "computer/screenUrl", { botId: bot.id }))
          .url,
      ).toContain("view_only=true");
      expect(
        (
          await raw(app, cookie, "computer/input", {
            botId: bot.id,
            kind: "key",
            payload: { key: "b" },
          })
        ).status,
      ).toBeGreaterThanOrEqual(400);
      const done = await waitFor(
        app,
        cookie,
        bot.id,
        (snap) => !snap.run || ["completed", "failed", "cancelled"].includes(snap.run.status),
      );
      expect(JSON.stringify(done.messages).toLowerCase()).toMatch(/skipped/);
      expect(JSON.stringify(done.messages).toLowerCase()).not.toMatch(/signed in/);
      expect(done.run?.status ?? "completed").not.toBe("waiting_takeover");
      expect(
        await prisma.event.findFirst({
          where: { runId: waiting.run?.id, type: "computer.takeover.released" },
          orderBy: { createdAt: "desc" },
        }),
      ).toMatchObject({ payload: { reason: "expired" } });
    } finally {
      if (previousTakeoverTtl === undefined) delete process.env.COMPUTER_TAKEOVER_TTL_MS;
      else process.env.COMPUTER_TAKEOVER_TTL_MS = previousTakeoverTtl;
    }
  });

  it("4c: a takeover authorizes input only on the controlled bot screen", async () => {
    const cookie = await signup(app, `takeover-scope-j-${stamp}@rakazo.test`, "Takeover Scope");
    const writer = await rpc<Bot>(app, cookie, "bots/create", {
      name: "Writer",
      title: "",
      description: "",
      instructions: "",
      notifyOnFinish: true,
    });
    const researcher = await rpc<Bot>(app, cookie, "bots/create", {
      name: "Researcher",
      title: "",
      description: "",
      instructions: "",
      notifyOnFinish: true,
    });

    await rpc(app, cookie, "computer/boot", { botId: writer.id });
    await rpc(app, cookie, "computer/takeover", { botId: writer.id });
    expect(
      (
        await raw(app, cookie, "computer/input", {
          botId: researcher.id,
          kind: "key",
          payload: { key: "A" },
        })
      ).status,
    ).toBeGreaterThanOrEqual(400);
    await rpc(app, cookie, "computer/release", { botId: writer.id });
  });

  it("4d: a stale Team release cannot clear a newer bot takeover", async () => {
    const cookie = await signup(
      app,
      `takeover-release-fence-j-${stamp}@rakazo.test`,
      "Release Fence",
      [
        signInTakeover,
        reply(
          "Signed in. The session stays on this computer.",
          sees("The user finished the login"),
        ),
      ],
    );
    const writer = await rpc<Bot>(app, cookie, "bots/create", {
      name: "Writer",
      title: "",
      description: "",
      instructions: "",
      notifyOnFinish: true,
    });
    const researcher = await rpc<Bot>(app, cookie, "bots/create", {
      name: "Researcher",
      title: "",
      description: "",
      instructions: "",
      notifyOnFinish: true,
    });

    await rpc(app, cookie, "computer/boot", { botId: writer.id });
    await rpc(app, cookie, "threads/send", {
      botId: researcher.id,
      text: signInAsk,
    });
    await waitFor(app, cookie, researcher.id, (snap) => snap.run?.status === "waiting_takeover");

    const writerLease = await rpc<{ leaseId: string; expiresAt: string }>(
      app,
      cookie,
      "computer/takeover",
      { botId: writer.id },
    );
    const releaseEventsBefore = await prisma.event.count({
      where: { botId: researcher.id, type: "computer.takeover.released" },
    });

    const originalSetScreenControl = sandbox.setScreenControl;
    let signalReleaseRevocation!: () => void;
    let allowReleaseRevocation!: () => void;
    const releaseRevocationReached = new Promise<void>((resolve) => {
      signalReleaseRevocation = resolve;
    });
    const releaseRevocationAllowed = new Promise<void>((resolve) => {
      allowReleaseRevocation = resolve;
    });
    const revokedLeases: string[] = [];
    sandbox.setScreenControl = async (_computer, interactive, context, controlToken) => {
      expect(interactive).toBe(false);
      revokedLeases.push(controlToken ?? "");
      if (revokedLeases.length !== 1) return;
      expect(context.botId).toBe(writer.id);
      expect(controlToken).toBe(writerLease.leaseId);
      signalReleaseRevocation();
      await releaseRevocationAllowed;
    };

    let staleRelease: Promise<{ ok: true }> | undefined;
    let researcherLease!: { leaseId: string; expiresAt: string };
    try {
      // Pause Release after it captures Writer's lease but before database finalization. The
      // replacement takeover then commits first, so the resumed Release must lose its lease CAS.
      staleRelease = rpc<{ ok: true }>(app, cookie, "computer/release", { botId: writer.id });
      await releaseRevocationReached;
      researcherLease = await rpc<{ leaseId: string; expiresAt: string }>(
        app,
        cookie,
        "computer/takeover",
        { botId: researcher.id },
      );
      allowReleaseRevocation();
      await staleRelease;
    } finally {
      allowReleaseRevocation();
      await staleRelease?.catch(() => undefined);
      sandbox.setScreenControl = originalSetScreenControl;
    }

    expect(researcherLease.leaseId).not.toBe(writerLease.leaseId);
    expect(revokedLeases).toEqual([writerLease.leaseId, writerLease.leaseId]);

    const writerRecord = await prisma.bot.findUniqueOrThrow({
      where: { id: writer.id },
      include: { computer: true },
    });
    const researcherRecord = await prisma.bot.findUniqueOrThrow({
      where: { id: researcher.id },
      include: { computer: true },
    });
    const computerId = writerRecord.computer!.id;
    expect(researcherRecord.computer!.id).toBe(computerId);
    const afterStaleRelease = await prisma.computer.findUniqueOrThrow({
      where: { id: computerId },
    });
    expect(afterStaleRelease.controlHolder).toBe("user");
    expect(afterStaleRelease.controlBotId).toBe(researcher.id);
    expect(afterStaleRelease.controlLeaseId).toBe(researcherLease.leaseId);
    expect(afterStaleRelease.controlLeaseExpiresAt?.toISOString()).toBe(researcherLease.expiresAt);
    expect(
      await prisma.event.count({
        where: { botId: researcher.id, type: "computer.takeover.released" },
      }),
    ).toBe(releaseEventsBefore);
    expect(
      (
        await prisma.run.findFirstOrThrow({
          where: { botId: researcher.id, status: "waiting_takeover" },
        })
      ).status,
    ).toBe("waiting_takeover");

    await rpc(app, cookie, "computer/release", { botId: researcher.id });
    const afterOwnerRelease = await prisma.computer.findUniqueOrThrow({
      where: { id: computerId },
    });
    expect(afterOwnerRelease).toMatchObject({
      controlHolder: "bot",
      controlBotId: null,
      controlLeaseId: null,
      controlLeaseExpiresAt: null,
    });
    await waitFor(
      app,
      cookie,
      researcher.id,
      (snap) => !snap.run || ["completed", "failed", "cancelled"].includes(snap.run.status),
    );
    expect(
      await prisma.event.count({
        where: { botId: researcher.id, type: "computer.takeover.released" },
      }),
    ).toBe(releaseEventsBefore + 1);
    const releaseEvent = await prisma.event.findFirstOrThrow({
      where: { botId: researcher.id, type: "computer.takeover.released" },
      orderBy: { seq: "desc" },
    });
    expect(releaseEvent.payload).toMatchObject({
      holder: "bot",
      leaseId: researcherLease.leaseId,
      reason: "released",
    });

    await rpc(app, cookie, "computer/release", { botId: researcher.id });
    expect(
      await prisma.event.count({
        where: { botId: researcher.id, type: "computer.takeover.released" },
      }),
    ).toBe(releaseEventsBefore + 1);
  });

  it("4e: concurrent Team takeovers never return another bot's lease", async () => {
    const cookie = await signup(
      app,
      `takeover-owner-race-j-${stamp}@rakazo.test`,
      "Takeover Owner Race",
    );
    const writer = await rpc<Bot>(app, cookie, "bots/create", {
      name: "Writer",
      title: "",
      description: "",
      instructions: "",
      notifyOnFinish: true,
    });
    const researcher = await rpc<Bot>(app, cookie, "bots/create", {
      name: "Researcher",
      title: "",
      description: "",
      instructions: "",
      notifyOnFinish: true,
    });
    const analyst = await rpc<Bot>(app, cookie, "bots/create", {
      name: "Analyst",
      title: "",
      description: "",
      instructions: "",
      notifyOnFinish: true,
    });

    await rpc(app, cookie, "computer/boot", { botId: writer.id });
    const writerLease = await rpc<{ leaseId: string }>(app, cookie, "computer/takeover", {
      botId: writer.id,
    });

    const originalSetScreenControl = sandbox.setScreenControl;
    let revocations = 0;
    let releaseRevocations!: () => void;
    const bothRevocationsReached = new Promise<void>((resolve) => {
      releaseRevocations = resolve;
    });
    const barrierTimeout = setTimeout(releaseRevocations, 1_000);
    sandbox.setScreenControl = async (_computer, interactive, _context, controlToken) => {
      expect(interactive).toBe(false);
      expect(controlToken).toBe(writerLease.leaseId);
      revocations += 1;
      if (revocations === 2) releaseRevocations();
      await bothRevocationsReached;
    };

    let responses: Response[] = [];
    try {
      responses = await Promise.all([
        raw(app, cookie, "computer/takeover", { botId: researcher.id }),
        raw(app, cookie, "computer/takeover", { botId: analyst.id }),
      ]);
    } finally {
      clearTimeout(barrierTimeout);
      releaseRevocations();
      sandbox.setScreenControl = originalSetScreenControl;
    }

    expect(revocations).toBe(2);
    expect(responses.map((response) => response.status).sort()).toEqual([200, 409]);
    const computer = await prisma.computer.findFirstOrThrow({
      where: { bots: { some: { id: writer.id } } },
      select: { controlBotId: true, controlLeaseId: true },
    });
    const winner = computer.controlBotId === researcher.id ? researcher : analyst;
    const successfulResponse = responses.find((response) => response.status === 200)!;
    await expect(successfulResponse.clone().json()).resolves.toMatchObject({
      json: { leaseId: computer.controlLeaseId },
    });

    await rpc(app, cookie, "computer/release", { botId: winner.id });
  });

  it("5: a routine wakes the bot and posts into the existing thread", async () => {
    const routineAsk = "write a file in your home called notes/result.txt that says routine-ok";
    const cookie = await signup(app, `routine-j-${stamp}@rakazo.test`, "Routine", [
      ...writes("notes/result.txt", "routine-ok\n", routineAsk),
      reply("Ran the legacy schedule.", sees("Run the legacy schedule once")),
    ]);
    const bot = await rpc<Bot>(app, cookie, "bots/create", {
      name: "Chief",
      title: "",
      description: "",
      instructions: "",
      notifyOnFinish: true,
    });
    const routine = await rpc<{ id: string; nextRunAt: string | null }>(
      app,
      cookie,
      "routines/create",
      {
        botId: bot.id,
        name: "Monday briefing",
        prompt: routineAsk,
        crons: ["0 9 * * 1"],
        timezone: "UTC",
        notify: true,
        active: true,
      },
    );
    expect(routine.nextRunAt).toBeTruthy();
    const dueAt = new Date(Date.now() - 1_000);
    await prisma.routine.update({
      where: { id: routine.id },
      data: { nextRunAt: dueAt },
    });
    await jobs.enqueue({
      name: "routine.wakeup",
      payload: { routineId: routine.id, scheduledFor: dueAt.toISOString() },
    });
    await jobs.enqueue({
      name: "routine.wakeup",
      payload: { routineId: routine.id, scheduledFor: dueAt.toISOString() },
    });
    // The routine's prompt is the run's input, not a chat message; its reply lands in the thread.
    const snap = await waitFor(app, cookie, bot.id, (s) =>
      s.messages.some((m) => JSON.stringify(m.blocks).includes("Saved notes/result.txt.")),
    );
    expect(snap.messages.length).toBeGreaterThan(0);
    expect(
      await rpc<{ content: string }>(app, cookie, "computer/readFile", {
        botId: bot.id,
        path: "notes/result.txt",
      }),
    ).toMatchObject({ content: "routine-ok\n" });
    const routineRuns = await prisma.run.count({
      where: { botId: bot.id, trigger: "routine" },
    });
    expect(routineRuns).toBe(1);
    const advanced = await prisma.routine.findUniqueOrThrow({ where: { id: routine.id } });
    expect(advanced.nextRunAt?.getTime()).toBeGreaterThan(dueAt.getTime());

    const legacyRunsBefore = await prisma.run.count({
      where: { botId: bot.id, trigger: "routine" },
    });
    const legacyDueAt = new Date(Date.now() - 1_000);
    const legacy = await prisma.routine.create({
      data: {
        spaceId: advanced.spaceId,
        userId: advanced.userId,
        botId: bot.id,
        name: "Legacy schedule",
        prompt: "Run the legacy schedule once",
        crons: ["0 0 9 * * *"],
        timezone: "UTC",
        notify: false,
        active: true,
        nextRunAt: legacyDueAt,
      },
    });
    await jobs.enqueue({
      name: "routine.wakeup",
      payload: { routineId: legacy.id, scheduledFor: legacyDueAt.toISOString() },
    });
    await waitForDatabase(async () => {
      const stored = await prisma.routine.findUnique({ where: { id: legacy.id } });
      return stored?.active === false && stored.nextRunAt === null;
    });
    // The wake is a session input; the bot's session starts its run.
    await waitForDatabase(
      async () =>
        (await prisma.run.count({ where: { botId: bot.id, trigger: "routine" } })) ===
        legacyRunsBefore + 1,
    );
    await settled(bot.id);
  });

  it("5b: tool-created schedules wake in the creating group or 1:1 thread", async () => {
    const cookie = await signup(app, `schedule-dest-j-${stamp}@rakazo.test`, "Schedule Dest", [
      reply("group-reminder-ok", sees("say group-reminder-ok")),
      reply("dm-reminder-ok", sees("say dm-reminder-ok")),
    ]);
    const me = await rpc<Me>(app, cookie, "me");
    const bot = await rpc<Bot>(app, cookie, "bots/create", {
      name: "Scheduler",
      title: "",
      description: "",
      instructions: "",
      notifyOnFinish: true,
    });
    const peer = await rpc<Bot>(app, cookie, "bots/create", {
      name: "Peer",
      title: "",
      description: "",
      instructions: "",
      notifyOnFinish: false,
    });
    const dmThread = await prisma.thread.findUniqueOrThrow({ where: { botId: bot.id } });
    const group = await rpc<{ id: string; threadId: string }>(app, cookie, "groups/create", {
      name: "Schedule room",
      botIds: [bot.id, peer.id],
    });
    const events = createThreadEvents(prisma);
    const scheduleDeps = { prisma, events, jobs };

    const groupCreated = await createScheduleFromTool(scheduleDeps, {
      actor: { spaceId: me.spaceId, userId: me.userId, email: "", isDeploymentOwner: false },
      botId: bot.id,
      threadId: group.threadId,
      name: "Group ping",
      prompt: "say group-reminder-ok",
      schedule: { delayMinutes: 1 },
    });
    expect(groupCreated).toMatchObject({ ok: true });
    if (!("ok" in groupCreated) || !groupCreated.ok)
      throw new Error("group schedule create failed");
    const groupRoutine = await prisma.routine.findUniqueOrThrow({
      where: { id: groupCreated.routineId },
    });
    expect(groupRoutine.threadId).toBe(group.threadId);
    expect(groupRoutine.crons).toEqual([ONCE_ROUTINE_CRON]);

    const groupDueAt = new Date(Date.now() - 1_000);
    await prisma.routine.update({
      where: { id: groupRoutine.id },
      data: { nextRunAt: groupDueAt },
    });
    await executor.wakeRoutine(groupRoutine.id, groupDueAt.toISOString());
    // The wake is an input of the bot's session in the routine's thread (routine-input.ts); the
    // session starts the routine's run there.
    const groupRun = await routineRunIn(bot.id, group.threadId);
    await settled(bot.id);
    expect(groupRun.threadId).toBe(group.threadId);
    expect(groupRun.threadId).not.toBe(dmThread.id);
    expect(groupRun.routineId).toBe(groupRoutine.id);
    expect(await firedIn(group.threadId, groupRoutine.id)).toBe(1);
    expect(await firedIn(dmThread.id, groupRoutine.id)).toBe(0);
    // The firing names the run it started.
    expect(
      await prisma.event.count({
        where: { threadId: group.threadId, type: "routine.fired", runId: groupRun.id },
      }),
    ).toBe(1);

    const dmCreated = await createScheduleFromTool(scheduleDeps, {
      actor: { spaceId: me.spaceId, userId: me.userId, email: "", isDeploymentOwner: false },
      botId: bot.id,
      threadId: dmThread.id,
      name: "DM ping",
      prompt: "say dm-reminder-ok",
      schedule: { delayMinutes: 1 },
    });
    expect(dmCreated).toMatchObject({ ok: true });
    if (!("ok" in dmCreated) || !dmCreated.ok) throw new Error("dm schedule create failed");
    const dmRoutine = await prisma.routine.findUniqueOrThrow({
      where: { id: dmCreated.routineId },
    });
    expect(dmRoutine.threadId).toBe(dmThread.id);

    const dmDueAt = new Date(Date.now() - 1_000);
    await prisma.routine.update({
      where: { id: dmRoutine.id },
      data: { nextRunAt: dmDueAt },
    });
    await executor.wakeRoutine(dmRoutine.id, dmDueAt.toISOString());
    const dmRun = await routineRunIn(bot.id, dmThread.id);
    await settled(bot.id);
    expect(dmRun.threadId).toBe(dmThread.id);
    expect(dmRun.routineId).toBe(dmRoutine.id);
    expect(
      await prisma.event.count({
        where: { threadId: dmThread.id, type: "routine.fired", runId: dmRun.id },
      }),
    ).toBe(1);
    expect(await firedIn(dmThread.id, dmRoutine.id)).toBe(1);
    expect(await firedIn(group.threadId, dmRoutine.id)).toBe(0);
  });

  it("allocates event and message cursors atomically under concurrent writes", async () => {
    const cookie = await signup(app, `sequence-j-${stamp}@rakazo.test`, "Sequence");
    const actor = await rpc<Me>(app, cookie, "me");
    const bot = await rpc<Bot>(app, cookie, "bots/create", {
      name: "Sequencer",
      title: "",
      description: "",
      instructions: "",
      notifyOnFinish: false,
    });
    const thread = await prisma.thread.findUniqueOrThrow({ where: { botId: bot.id } });

    await Promise.all(
      Array.from({ length: 40 }, (_, index) =>
        appendEvent(prisma, {
          spaceId: actor.spaceId,
          threadId: thread.id,
          botId: bot.id,
          type: "thread.progress",
          payload: { delta: String(index) },
        }),
      ),
    );
    await Promise.all(
      Array.from({ length: 40 }, (_, index) =>
        createThreadMessage(prisma, {
          threadId: thread.id,
          role: "system",
          blocks: [{ kind: "meta", text: String(index) }],
        }),
      ),
    );

    const [events, messages] = await Promise.all([
      prisma.event.findMany({ where: { threadId: thread.id }, orderBy: { seq: "asc" } }),
      prisma.message.findMany({ where: { threadId: thread.id }, orderBy: { seq: "asc" } }),
    ]);
    // The bot's creation intro wrote to the thread first; every cursor stays gapless and unique.
    expect(events.map((row) => row.seq)).toEqual(Array.from(events, (_, i) => i));
    expect(messages.map((row) => row.seq)).toEqual(Array.from(messages, (_, i) => i));
    expect(events.filter((row) => row.type === "thread.progress")).toHaveLength(40);
    expect(messages.filter((row) => row.role === "system")).toHaveLength(40);
  });

  it("6: fake, managed-sandbox emulator, and desktop executor run the same graphical task", async () => {
    const ctx = {
      operationId: "1",
      traceId: "1",
      spaceId: "w",
      userId: "u",
      signal: new AbortController().signal,
    };
    const fake = new FakeSandboxProvider();
    const managed = new ManagedSandboxEmulator();
    const desktop = new DesktopSandboxProvider();
    const a = await fake.provision({ botId: "ja", homePath: "/tmp/ja" }, ctx);
    const b = await managed.provision({ botId: "jb", homePath: "/tmp/jb" }, ctx);
    const c = await desktop.provision({ botId: "jc", homePath: "/tmp/jc" }, ctx);
    let out = "";
    for await (const event of fake.execute(a, { argv: ["echo", "same-task"] }, ctx)) {
      if (event.type === "stdout") out += event.data;
    }
    for await (const event of managed.execute(b, { argv: ["echo", "same-task"] }, ctx)) {
      if (event.type === "stdout") out += event.data;
    }
    for await (const event of desktop.execute(c, { argv: ["echo", "same-task"] }, ctx)) {
      if (event.type === "stdout") out += event.data;
    }
    expect(out.match(/same-task/g)?.length).toBe(3);
    await desktop.destroy(c, ctx);
  });

  it("7: destination write is independently inspectable and credentials stay out of the thread", async () => {
    const cookie = await signup(app, `dest-j-${stamp}@rakazo.test`, "Dest", [
      ...destinationNote(crmAsk),
    ]);
    const bot = await rpc<Bot>(app, cookie, "bots/create", {
      name: "Chief",
      title: "",
      description: "",
      instructions: "",
      notifyOnFinish: true,
    });
    const before = connector.records.length;
    const secret = "test-openrouter-key-not-a-real-secret";
    await rpc(app, cookie, "models/connect", {
      provider: "openrouter",
      apiKey: secret,
      label: "test",
      modelId: "openrouter/auto",
    });
    await pinModel(app, cookie, bot.id);
    const shown = await sendAndWait(app, cookie, bot.id, crmAsk);
    // An outside write shows its card first and writes nothing until it is confirmed (P17).
    expect(connector.records.length).toBe(before);
    await pressCard(app, cookie, bot.id, shown, "allow");
    expect(connector.records.length).toBeGreaterThan(before);
    const snap = await rpc<Snap>(app, cookie, "threads/get", { botId: bot.id });
    expect(JSON.stringify(snap)).not.toContain(secret);
    const inspect = await fetch(`http://127.0.0.1:${connector.port}/records`);
    const records = (await inspect.json()) as Array<{
      id: string;
      collection: string;
      title: string;
      body: string;
    }>;
    const [newRecord] = records.slice(before);
    expect(records).toHaveLength(before + 1);
    expect(newRecord).toMatchObject({
      collection: "notes",
      title: "Rakazo result",
      body: crmAsk,
    });
    const actions = await prisma.externalEffect.findMany({
      where: { run: { botId: bot.id }, status: "completed" },
      select: { result: true },
    });
    const writes = actions.flatMap(({ result }) => {
      const payload = result as { id?: string; written?: boolean } | null;
      return payload?.written && payload.id ? [payload.id] : [];
    });
    expect(writes).toEqual([newRecord!.id]);
    const stored = await fetch(
      `http://127.0.0.1:${connector.port}/records/${writes[0]}`,
    );
    expect(stored.status).toBe(200);
    expect(await stored.json()).toEqual(newRecord);
  });

  it("8: retrying a completed effect does not duplicate the destination write", async () => {
    // The write lands, then the model stream drops; the session retries the model turn
    // (SESSION_RETRY), which must not run the completed write again.
    const [write, written] = destinationNote(crmAsk);
    const cookie = await signup(app, `crash-j-${stamp}@rakazo.test`, "Crash", [
      write!,
      {
        expect: wroteNote,
        response: { type: "disconnect" },
      },
      written!,
    ]);
    const bot = await rpc<Bot>(app, cookie, "bots/create", {
      name: "Chief",
      title: "",
      description: "",
      instructions: "",
      notifyOnFinish: true,
    });
    const before = connector.records.length;
    const shown = await sendAndWait(app, cookie, bot.id, crmAsk);
    await pressCard(app, cookie, bot.id, shown, "allow");
    expect(connector.records.length).toBe(before + 1);
    const answered = await prisma.run.findFirstOrThrow({
      where: { botId: bot.id, trigger: { not: "user" } },
      orderBy: { createdAt: "desc" },
    });
    expect(answered.status).toBe("completed");
  });

  it("9: export includes memory and the bot's own files but not secrets or browser sessions", async () => {
    const exportAsk = "write a file in your home called notes/result.txt that says export-ok";
    const otherAsk = "write a file in your home called notes/other.txt that says other-bot-private";
    const cookie = await signup(app, `export-j-${stamp}@rakazo.test`, "Export", [
      ...writes("notes/result.txt", "export-ok\n", exportAsk),
      ...writes("notes/other.txt", "other-bot-private\n", otherAsk),
    ]);
    const bot = await rpc<Bot>(app, cookie, "bots/create", {
      name: "Chief",
      title: "",
      description: "",
      instructions: "Be useful",
      notifyOnFinish: true,
    });
    await pinModel(app, cookie, bot.id);
    await sendAndWait(app, cookie, bot.id, exportAsk);
    const other = await rpc<Bot>(app, cookie, "bots/create", {
      name: "Other",
      title: "",
      description: "",
      instructions: "",
      notifyOnFinish: true,
    });
    // bots/create waits for the new bot's introduction. Keep the emulator as the default
    // until both introductions finish, then add the connection the export must exclude.
    const secret = "test-openrouter-key-not-a-real-secret";
    await rpc(app, cookie, "models/connect", {
      provider: "openrouter",
      apiKey: secret,
      label: "hidden",
      modelId: "openrouter/auto",
    });
    await pinModel(app, cookie, other.id);
    await sendAndWait(app, cookie, other.id, otherAsk);
    // Export reads the saved home; stopping the Team Computer saves what the bots wrote on it.
    await rpc(app, cookie, "computer/stop", { botId: bot.id });
    const manifest = await rpc<{ files: Array<{ path: string }> }>(app, cookie, "export/bot", {
      botId: bot.id,
    });
    const rawJson = JSON.stringify(manifest);
    expect(manifest.files.map((file) => file.path)).toContain("notes/result.txt");
    expect(rawJson).toContain("export-ok");
    expect(rawJson).not.toContain("other-bot-private");
    expect(rawJson).toContain("Be useful");
    expect(rawJson).not.toContain(secret);
    expect(rawJson).not.toMatch(/browserProfile|ciphertext|sessionCookie/i);
  });

  it("10: bots can be archived safely and deleted with or without their memories", async () => {
    const deleteAsk = "write a file in your home called notes/result.txt that says delete-ok";
    const ada = await signup(app, `delete-j-${stamp}@rakazo.test`, "Delete Ada", [
      ...writes("notes/result.txt", "delete-ok\n", deleteAsk),
    ]);
    const bob = await signup(app, `delete-bob-j-${stamp}@rakazo.test`, "Delete Bob");
    await owner(`delete-j-${stamp}@rakazo.test`);
    const keep = await rpc<Bot>(app, ada, "bots/create", {
      name: "Keep",
      title: "",
      description: "",
      instructions: "",
      notifyOnFinish: true,
    });
    const gone = await rpc<Bot>(app, ada, "bots/create", {
      name: "Gone",
      title: "",
      description: "",
      instructions: "",
      notifyOnFinish: true,
      computerMode: "dedicated",
    });
    const forget = await rpc<Bot>(app, ada, "bots/create", {
      name: "Forget",
      title: "",
      description: "",
      instructions: "",
      notifyOnFinish: true,
    });
    const goneMemory = await prisma.memoryDocument.findFirstOrThrow({ where: { botId: gone.id } });
    const forgetMemory = await prisma.memoryDocument.findFirstOrThrow({
      where: { botId: forget.id },
    });
    await prisma.memoryDocument.update({
      where: { id: goneMemory.id },
      data: { content: "important retained context" },
    });
    await sendAndWait(app, ada, gone.id, deleteAsk);
    const goneArtifact = await rpc<{ id: string }>(app, ada, "artifacts/create", {
      botId: gone.id,
      name: "delete-me.txt",
      mimeType: "text/plain",
      contentBase64: Buffer.from("fake artifact content").toString("base64"),
    });
    const home = path.join(dataDir, "homes", gone.id);
    expect(existsSync(home)).toBe(true);
    // Spend that really happened, written directly with known numbers, the same way this file
    // creates runs and tasks elsewhere.
    const goneBotRow = await prisma.bot.findUniqueOrThrow({
      where: { id: gone.id },
      select: { spaceId: true, userId: true },
    });
    const goneSpend = await prisma.usageRecord.create({
      data: {
        spaceId: goneBotRow.spaceId,
        botId: gone.id,
        userId: goneBotRow.userId,
        provider: "anthropic",
        model: "claude-sonnet-4-5",
        inputTokens: 1200,
        outputTokens: 340,
      },
    });

    const stolen = await raw(app, bob, "bots/archive", { botId: gone.id });
    expect(stolen.status).toBeGreaterThanOrEqual(400);
    expect((await rpc<Bot[]>(app, ada, "bots/list")).map((bot) => bot.id)).toContain(gone.id);

    await rpc(app, ada, "bots/archive", { botId: gone.id });
    expect((await rpc<Bot[]>(app, ada, "bots/list")).map((bot) => bot.id)).not.toContain(gone.id);
    expect((await rpc<Bot[]>(app, ada, "bots/listArchived")).map((bot) => bot.id)).toContain(
      gone.id,
    );
    expect(await prisma.artifact.findUnique({ where: { id: goneArtifact.id } })).not.toBeNull();
    expect(existsSync(home)).toBe(true);

    await rpc(app, ada, "bots/restore", { botId: gone.id });
    expect((await rpc<Bot[]>(app, ada, "bots/list")).map((bot) => bot.id)).toContain(gone.id);

    await rpc(app, ada, "bots/remove", { botId: gone.id, deleteMemories: false });
    const list = await rpc<Bot[]>(app, ada, "bots/list");
    expect(list.map((bot) => bot.id)).toEqual(expect.arrayContaining([keep.id, forget.id]));
    expect((await raw(app, ada, "bots/get", { botId: gone.id })).status).toBeGreaterThanOrEqual(
      400,
    );
    expect(
      await prisma.memoryDocument.findUniqueOrThrow({ where: { id: goneMemory.id } }),
    ).toMatchObject({
      botId: null,
      scope: "user",
      content: "important retained context",
    });
    // The name is the half that makes a detached usage row readable: bot_deletions is keyed by
    // the bot id, so a per-bot spend report can still label spend that belongs to a bot that
    // no longer exists.
    expect(await prisma.botDeletion.findUniqueOrThrow({ where: { id: gone.id } })).toMatchObject({
      name: "Gone",
      memoriesPreserved: true,
    });
    expect(await prisma.artifact.findUnique({ where: { id: goneArtifact.id } })).toBeNull();
    expect(existsSync(home)).toBe(false);
    // Deleting a bot must not erase what it cost, nor which bot cost it. botId has no foreign
    // key, so it outlives the bot and stays joinable against bot_deletions for the name.
    expect(
      await prisma.usageRecord.findUniqueOrThrow({ where: { id: goneSpend.id } }),
    ).toMatchObject({ botId: gone.id, inputTokens: 1200, outputTokens: 340 });

    await rpc(app, ada, "bots/remove", { botId: forget.id, deleteMemories: true });
    expect(await prisma.memoryDocument.findUnique({ where: { id: forgetMemory.id } })).toBeNull();
  });

  it("11: deleting an account removes the user and personal workspace data", async () => {
    const email = `account-delete-j-${stamp}@rakazo.test`;
    const cookie = await signup(app, email, "Delete Account");
    const me = await rpc<Me>(app, cookie, "me");
    const bot = await rpc<Bot>(app, cookie, "bots/create", {
      name: "Temporary",
      title: "",
      description: "",
      instructions: "",
      notifyOnFinish: true,
    });

    const deleted = await app.request("/api/auth/delete-user", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        cookie,
        origin: "http://127.0.0.1:5173",
      },
      body: JSON.stringify({ password: "password12" }),
    });

    expect(deleted.status).toBe(200);
    expect(await prisma.user.findUnique({ where: { id: me.userId } })).toBeNull();
    expect(await prisma.organization.findUnique({ where: { id: me.spaceId } })).toBeNull();
    expect(await prisma.bot.findUnique({ where: { id: bot.id } })).toBeNull();
    expect((await raw(app, cookie, "me")).status).toBeGreaterThanOrEqual(400);
  });

  it("12: a bot can spawn a regular bot and must confirm the name to delete it", async () => {
    const spawn = (name: string, asked: string) => [
      call(
        "spawn_bot",
        { name, title: `${name} specialist`, instructions: `You are ${name}.` },
        sees(asked),
      ),
      reply(`Created ${name}.`, (request) =>
        expect(lastToolResult(request)).not.toMatchObject({ error: expect.anything() }),
      ),
    ];
    const archive = (name: string, outcome: (result: unknown) => void) => [
      call("archive_bot", { confirm_name: name }, sees(`delete the bot named ${name}`)),
      reply(`Handled ${name}.`, (request) => outcome(lastToolResult(request))),
    ];
    // A builtin's failure is thrown, so the model reads its words, never a result object.
    const refused = (result: unknown) => expect(result).toEqual(expect.any(String));
    const cookie = await signup(app, `spawn-j-${stamp}@rakazo.test`, "Spawn", [
      ...spawn("Scout", "spawn a bot named Scout to research venues"),
      ...spawn("Nested", "spawn a bot named Nested"),
      // Nested was created by Scout, so Chief cannot archive it; no bot has the wrong name.
      ...archive("Nested", refused),
      ...archive("WrongName", refused),
      ...archive("Scout", (result) =>
        expect(result).not.toMatchObject({ error: expect.anything() }),
      ),
    ]);
    const parent = await rpc<Bot>(app, cookie, "bots/create", {
      name: "Chief",
      title: "",
      description: "",
      instructions: "",
      notifyOnFinish: true,
    });
    await sendAndWait(app, cookie, parent.id, "spawn a bot named Scout to research venues");
    const listed = await rpc<Bot[]>(app, cookie, "bots/list");
    const scout = listed.find((bot) => bot.name === "Scout");
    expect(scout).toBeTruthy();
    expect(ownBotNames(listed)).toEqual(["Chief", "Scout"]);
    await waitFor(
      app,
      cookie,
      scout!.id,
      (s) => !s.run || ["completed", "failed", "cancelled"].includes(s.run.status),
    );
    const snap = await rpc<Snap>(app, cookie, "threads/get", { botId: parent.id });
    expect(JSON.stringify(snap.messages)).toMatch(/child_bot|Scout/);

    await sendAndWait(app, cookie, scout!.id, "spawn a bot named Nested");
    const afterNested = await rpc<Bot[]>(app, cookie, "bots/list");
    const nested = afterNested.find((bot) => bot.name === "Nested");
    expect(nested).toBeTruthy();
    expect(ownBotNames(afterNested)).toEqual(["Chief", "Nested", "Scout"]);
    await waitFor(
      app,
      cookie,
      nested!.id,
      (s) => !s.run || ["completed", "failed", "cancelled"].includes(s.run.status),
    );

    await sendAndWait(app, cookie, parent.id, "delete the bot named Nested");
    expect((await rpc<Bot[]>(app, cookie, "bots/list")).some((bot) => bot.id === nested!.id)).toBe(
      true,
    );

    await sendAndWait(app, cookie, parent.id, "delete the bot named WrongName");
    expect((await rpc<Bot[]>(app, cookie, "bots/list")).some((bot) => bot.id === scout!.id)).toBe(
      true,
    );

    await sendAndWait(app, cookie, parent.id, "delete the bot named Scout");
    const afterScout = await rpc<Bot[]>(app, cookie, "bots/list");
    expect(afterScout.some((bot) => bot.id === scout!.id)).toBe(false);
    expect(afterScout.some((bot) => bot.id === nested!.id)).toBe(true);

    await rpc(app, cookie, "bots/remove", { botId: parent.id });
    expect(ownBotNames(await rpc<Bot[]>(app, cookie, "bots/list"))).toEqual(["Nested"]);
  });

  it("12b: a bot can silence and resume its own finish notifications", async () => {
    const cookie = await signup(app, `notify-finish-j-${stamp}@rakazo.test`, "Notify", [
      call("update_bot", { notifyOnFinish: false }, sees("silence finish notifications")),
      reply("Finish notifications are off."),
      call("update_bot", { notifyOnFinish: true }, sees("resume finish notifications")),
      reply("Finish notifications are on."),
    ]);
    const bot = await rpc<Bot>(app, cookie, "bots/create", {
      name: "Chief",
      title: "",
      description: "",
      instructions: "",
      notifyOnFinish: true,
    });
    expect(bot.notifyOnFinish).toBe(true);

    await sendAndWait(app, cookie, bot.id, "silence finish notifications");
    const silenced = (await rpc<Bot[]>(app, cookie, "bots/list")).find((row) => row.id === bot.id);
    expect(silenced?.notifyOnFinish).toBe(false);
    expect((await rpc<Bot>(app, cookie, "bots/get", { botId: bot.id })).notifyOnFinish).toBe(false);

    await sendAndWait(app, cookie, bot.id, "resume finish notifications");
    expect(
      (await rpc<Bot[]>(app, cookie, "bots/list")).find((row) => row.id === bot.id)?.notifyOnFinish,
    ).toBe(true);
    expect((await rpc<Bot>(app, cookie, "bots/get", { botId: bot.id })).notifyOnFinish).toBe(true);
  });

  it("13: a subagent shows up in the parent thread without creating a bot", async () => {
    const ask = "run a subagent to summarize the notes";
    const cookie = await signup(app, `subagent-j-${stamp}@rakazo.test`, "Subagent", [
      reply("Summary of the notes: nothing is open.", sees(ask)),
    ]);
    const bot = await rpc<Bot>(app, cookie, "bots/create", {
      name: "Chief",
      title: "",
      description: "",
      instructions: "",
      notifyOnFinish: true,
    });
    const before = (await rpc<Bot[]>(app, cookie, "bots/list")).length;
    // The work is answered in the parent's own thread; no bot is created for it.
    const snap = await sendAndWait(app, cookie, bot.id, ask);
    expect(JSON.stringify(snap.messages)).toContain("Summary of the notes");
    expect(await rpc<Bot[]>(app, cookie, "bots/list")).toHaveLength(before);
  });

  it("11: compose backup docs and dump tooling exist", async () => {
    expect(existsSync(path.resolve("infra/compose/docker-compose.yml"))).toBe(true);
    expect(existsSync(path.resolve("scripts/backup.sh"))).toBe(true);
    expect(existsSync(path.resolve("scripts/restore.sh"))).toBe(true);
    const docs = readFileSync(path.resolve("README.md"), "utf8");
    expect(docs).toContain("./scripts/backup.sh");
    expect(docs).toContain("./scripts/restore.sh backups/<stamp>");
    expect(docs).toMatch(/pg_dump/);
  });

  it("14: this-mac is refused unless the sandbox is docker", async () => {
    const cookie = await signup(app, `host-j-${stamp}@rakazo.test`, "Host");
    const me = await rpc<Me>(app, cookie, "me");
    expect(me.canChooseHostComputer).toBe(false);
    await prisma.deploymentSettings.update({
      where: { id: "default" },
      data: { ownerUserId: me.userId },
    });
    const res = await raw(app, cookie, "deployment/update", { computerHost: "this-mac" });
    const text = await res.text();
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(text).toMatch(/This Mac mode is only available/i);
  });

  it("15: ask, answer, stop, follow-up, and clientNonce stay consistent", async () => {
    const followUpAsk = "write a file in your home called notes/result.txt that says followup-ok";
    const nonceAsk = "write a file in your home called notes/result.txt that says nonce-ok";
    const working = keepWorking();
    const cookie = await signup(app, `ask-j-${stamp}@rakazo.test`, "Ask", [
      askCity,
      reply("Using Paris.", sees("Paris")),
      working.step,
      ...writes("notes/result.txt", "followup-ok\n", followUpAsk),
      ...writes("notes/result.txt", "nonce-ok\n", nonceAsk),
    ]);
    const bot = await rpc<Bot>(app, cookie, "bots/create", {
      name: "Chief",
      title: "",
      description: "",
      instructions: "",
      notifyOnFinish: true,
    });
    await rpc(app, cookie, "bots/update", { botId: bot.id, title: "Updated chief" });
    expect((await rpc<Bot>(app, cookie, "bots/get", { botId: bot.id })).title).toBe(
      "Updated chief",
    );

    const asked = { runId: await sendRun(app, cookie, bot.id, { text: cityAsk }) };
    const waiting = await waitFor(
      app,
      cookie,
      bot.id,
      (snap) => snap.run?.status === "waiting_input",
    );
    expect(JSON.stringify(waiting.messages)).toMatch(/which city/i);
    const askMessage = waiting.messages.find((message) =>
      message.blocks.some((block) => block.kind === "ask"),
    );
    expect(askMessage).toBeTruthy();
    await rpc(app, cookie, "threads/answer", {
      botId: bot.id,
      runId: asked.runId,
      messageId: askMessage!.id,
      answer: "Paris",
    });
    const answered = await waitFor(
      app,
      cookie,
      bot.id,
      (snap) => !snap.run || ["completed", "failed", "cancelled"].includes(snap.run.status),
    );
    expect(answered.run?.status ?? "completed").toBe("completed");

    await rpc(app, cookie, "threads/send", { botId: bot.id, text: keepWorkingAsk });
    await working.opened;
    const hanging = await prisma.run.findFirstOrThrow({
      where: { botId: bot.id },
      orderBy: { createdAt: "desc" },
    });
    await rpc(app, cookie, "threads/stop", { botId: bot.id });
    await waitFor(app, cookie, bot.id, (snap) => !snap.run);
    expect((await prisma.run.findUniqueOrThrow({ where: { id: hanging.id } })).status).toBe(
      "cancelled",
    );

    await rpc(app, cookie, "threads/followUp", {
      botId: bot.id,
      text: followUpAsk,
    });
    await settled(bot.id);
    expect(
      (
        await rpc<{ content: string }>(app, cookie, "computer/readFile", {
          botId: bot.id,
          path: "notes/result.txt",
        })
      ).content,
    ).toContain("followup-ok");

    const first = await rpc<ThreadSent>(app, cookie, "threads/send", {
      botId: bot.id,
      text: nonceAsk,
      clientNonce: `nonce-${stamp}`,
    });
    const second = await rpc<ThreadSent>(app, cookie, "threads/send", {
      botId: bot.id,
      text: "write a file in your home called notes/result.txt that says nonce-dup",
      clientNonce: `nonce-${stamp}`,
    });
    // The replay is the same message, not a second one.
    expect(second.seq).toBe(first.seq);
    await settled(bot.id);
    const file = await rpc<{ content: string }>(app, cookie, "computer/readFile", {
      botId: bot.id,
      path: "notes/result.txt",
    });
    expect(file.content).toContain("nonce-ok");
    expect(file.content).not.toContain("nonce-dup");
  });

  it("15b: a free-text chat message answers a waiting ask", async () => {
    const cookie = await signup(app, `ask-freetext-j-${stamp}@rakazo.test`, "Ask Free", [
      askCity,
      reply("Using Paris.", (request) =>
        expect(lastToolResult(request)).toMatchObject({ answer: "Paris" }),
      ),
    ]);
    const bot = await rpc<Bot>(app, cookie, "bots/create", {
      name: "Chief",
      title: "",
      description: "",
      instructions: "",
      notifyOnFinish: true,
    });

    const asked = { runId: await sendRun(app, cookie, bot.id, { text: cityAsk }) };
    const waiting = await waitFor(
      app,
      cookie,
      bot.id,
      (snap) => snap.run?.id === asked.runId && snap.run.status === "waiting_input",
    );
    expect(
      waiting.messages.some((message) =>
        message.blocks.some((block) => block.kind === "ask" && block.status !== "answered"),
      ),
    ).toBe(true);

    await rpc(app, cookie, "threads/send", {
      botId: bot.id,
      text: "Paris",
      clientNonce: `ask-freetext-${stamp}`,
    });
    // The typed message is the card call's answer (session-host.ts `messageAnswersCards`): the
    // card stops waiting and the bot's next request carries { answer } as the call's result.
    await settled(bot.id);
    const answered = await rpc<Snap>(app, cookie, "threads/get", { botId: bot.id });
    // The card records the typed words as its answer, so it reads answered, not expired.
    expect(
      answered.messages.flatMap((message) => message.blocks).find((block) => block.kind === "ask"),
    ).toMatchObject({ status: "answered", answer: "Paris", answeredInChat: true });
    await waitForDatabase(async () => {
      const run = await prisma.run.findUnique({ where: { id: asked.runId } });
      return run?.status === "completed";
    });
    expect((await prisma.run.findUniqueOrThrow({ where: { id: asked.runId } })).status).toBe(
      "completed",
    );
  });

  it("16: routine test-run and plugin connect/revoke", async () => {
    const testRunAsk = "write a file in your home called notes/result.txt that says testrun-ok";
    const ada = await signup(app, `plug-j-${stamp}@rakazo.test`, "Plug Ada", [
      ...writes("notes/result.txt", "testrun-ok\n", testRunAsk),
    ]);
    const bob = await signup(app, `plug-bob-j-${stamp}@rakazo.test`, "Plug Bob");
    await owner(`plug-j-${stamp}@rakazo.test`);
    const bot = await rpc<Bot>(app, ada, "bots/create", {
      name: "Chief",
      title: "",
      description: "",
      instructions: "",
      notifyOnFinish: true,
    });
    const routine = await rpc<{ id: string }>(app, ada, "routines/create", {
      botId: bot.id,
      name: "Test now",
      prompt: testRunAsk,
      crons: ["0 9 * * 1"],
      timezone: "UTC",
      notify: false,
      active: false,
    });
    // A test run is an input of the bot's session; the session runs it.
    expect(await rpc(app, ada, "routines/testRun", { routineId: routine.id })).toEqual({
      ok: true,
    });
    await settled(bot.id);
    const file = await rpc<{ content: string }>(app, ada, "computer/readFile", {
      botId: bot.id,
      path: "notes/result.txt",
    });
    expect(file.content).toContain("testrun-ok");

    const started = await rpc<{ connectionId: string; authorizationUrl: string | null }>(
      app,
      ada,
      "connections/begin",
      { provider: "gmail", displayName: "Gmail" },
    );
    expect(started.authorizationUrl).toBeNull();
    const connected = await rpc<{ status: string }>(app, ada, "connections/complete", {
      connectionId: started.connectionId,
    });
    expect(connected.status).toBe("connected");
    await rpc(app, bob, "connections/revoke", { connectionId: started.connectionId });
    expect(
      (await rpc<Array<{ id: string; status: string }>>(app, ada, "connections/list")).find(
        (row) => row.id === started.connectionId,
      )?.status,
    ).toBe("connected");
    await rpc(app, ada, "connections/revoke", { connectionId: started.connectionId });
    expect(
      (await rpc<Array<{ id: string; status: string }>>(app, ada, "connections/list")).find(
        (row) => row.id === started.connectionId,
      )?.status,
    ).toBe("revoked");
  });

  it("54: group chats share one transcript with mentions and handoffs", async () => {
    // Several of the group's bots answer at once, so the model answers each request by whose
    // turn it is and what the person asked of it, as a model would; any other turn is a reply.
    const groupModel: ModelEmulatorStep = {
      expect() {},
      response: (request) => {
        const lastUser = JSON.stringify(
          request.messages.filter((m) => m.role === "user").at(-2)?.content ?? "",
        );
        const self = String(request.messages[0]?.content ?? "").split(":")[0];
        const lastIsTool = request.messages.at(-1)?.role === "tool";
        if (!lastIsTool && self === "BotA" && lastUser.includes("hand this to Writer"))
          return {
            type: "tool",
            id: callId("delegate_work"),
            name: "delegate_work",
            arguments: { agent: "Writer" },
          };
        if (!lastIsTool && lastUser.includes("ask me which city"))
          return {
            type: "tool",
            id: callId("ask_user"),
            name: "ask_user",
            arguments: {
              question: "Which city should I use?",
              options: ["Berlin", "Seoul", "Toronto", "Lisbon"],
            },
          };
        return { type: "text", text: `${self} is on it.` };
      },
    };
    const ada = await signup(app, `ada-g-${stamp}@rakazo.test`, "Ada Groups", [
      // Two mentioned, one coordinator, BotA's handoff, the job and its result, the ask and its
      // answer, two mentioned again, the 1:1 message and the attachment.
      ...Array.from({ length: 12 }, () => groupModel),
    ]);
    const adaMe = await rpc<Me>(app, ada, "me");
    const botA = await rpc<Bot>(app, ada, "bots/create", {
      name: "BotA",
      title: "Researcher",
      description: "",
      instructions: "",
      notifyOnFinish: true,
    });
    const botB = await rpc<Bot>(app, ada, "bots/create", {
      name: "BotB",
      title: "Writer",
      description: "",
      instructions: "",
      notifyOnFinish: true,
    });
    const botC = await rpc<Bot>(app, ada, "bots/create", {
      name: "Writer",
      title: "Editor",
      description: "",
      instructions: "",
      notifyOnFinish: true,
    });
    const botD = await rpc<Bot>(app, ada, "bots/create", {
      name: "Research Writer",
      title: "Analyst",
      description: "",
      instructions: "",
      notifyOnFinish: true,
    });
    const group = await rpc<{ id: string; threadId: string; members: Array<{ botId: string }> }>(
      app,
      ada,
      "groups/create",
      { name: "Research squad", botIds: [botA.id, botB.id, botC.id, botD.id] },
    );
    const listed = await rpc<Array<{ id: string }>>(app, ada, "groups/list");
    expect(listed.some((row) => row.id === group.id)).toBe(true);
    expect((await rpc<Bot[]>(app, ada, "bots/list")).map((b) => b.id)).toEqual(
      expect.arrayContaining([botA.id, botB.id, botC.id, botD.id]),
    );

    // Mention chips pick members; the words alone go to the coordinator (thread-target.ts).
    await sendGroupAndWait(app, ada, group.id, "@BotA gather sources. @BotB summarize.", [
      botA.id,
      botB.id,
    ]);
    const mentioned = await rpc<Snap & { threadId: string }>(app, ada, "threads/get", {
      groupId: group.id,
    });
    expect(new Set(mentioned.messages.map((m) => m.seq)).size).toBeGreaterThan(0);
    const runsAfterMention = await prisma.run.findMany({
      where: { threadId: group.threadId, botId: { in: [botA.id, botB.id] } },
      orderBy: { createdAt: "desc" },
      take: 4,
    });
    expect(runsAfterMention.some((run) => run.botId === botA.id)).toBe(true);
    expect(runsAfterMention.some((run) => run.botId === botB.id)).toBe(true);

    const countUserRuns = async (botId: string) =>
      prisma.run.count({
        where: { threadId: group.threadId, trigger: "user", botId },
      });
    const botABefore = await countUserRuns(botA.id);
    const botBBefore = await countUserRuns(botB.id);
    const botCBefore = await countUserRuns(botC.id);
    const botDBefore = await countUserRuns(botD.id);
    await sendGroupAndWait(app, ada, group.id, "hello team");
    expect(
      (await countUserRuns(botA.id)) +
        (await countUserRuns(botB.id)) +
        (await countUserRuns(botC.id)) +
        (await countUserRuns(botD.id)),
    ).toBe(botABefore + botBBefore + botCBefore + botDBefore + 1);

    await sendGroupAndWait(app, ada, group.id, "@BotA hand this to Writer for the draft", [
      botA.id,
    ]);
    const handoffSnap = await rpc<Snap>(app, ada, "threads/get", { groupId: group.id });
    expect(
      handoffSnap.messages.some((message) =>
        (message.blocks as Array<{ kind?: string }>).some((block) => block.kind === "handoff"),
      ),
    ).toBe(true);

    const groupAskSent = await rpc<ThreadSent>(app, ada, "threads/send", {
      groupId: group.id,
      text: "@Research Writer ask me which city to use",
      mentions: chips([botD.id]),
    });
    const groupAsk = { runId: await groupRunOf(group.id, groupAskSent, botD.id) };
    await waitForDatabase(async () => {
      const run = await prisma.run.findUnique({ where: { id: groupAsk.runId } });
      return run?.status === "waiting_input";
    });
    const groupsWithActiveMember = await rpc<
      Array<{ id: string; members: Array<{ botId: string; status?: string }> }>
    >(app, ada, "groups/list");
    expect(
      groupsWithActiveMember
        .find((listedGroup) => listedGroup.id === group.id)
        ?.members.find((member) => member.botId === botD.id)?.status,
    ).toBe("waiting_input");
    const activeGroupSnapshot = await rpc<{
      members?: Array<{ botId: string; status?: string }>;
    }>(app, ada, "threads/get", { groupId: group.id });
    expect(activeGroupSnapshot.members?.find((member) => member.botId === botD.id)?.status).toBe(
      "waiting_input",
    );
    const concurrentRun = await prisma.run.create({
      data: {
        spaceId: botA.spaceId,
        botId: botA.id,
        threadId: group.threadId,
        userId: adaMe.userId,
        status: "running",
        trigger: "user",
        createdAt: new Date(Date.now() + 1_000),
      },
    });
    const askSnapshot = await rpc<Snap>(app, ada, "threads/get", { groupId: group.id });
    // Waiting asks win the headline run even when a newer busy run exists.
    expect(askSnapshot.run?.id).toBe(groupAsk.runId);
    expect(askSnapshot.activeRuns?.some((run) => run.id === concurrentRun.id)).toBe(true);
    expect(askSnapshot.activeRuns?.some((run) => run.id === groupAsk.runId)).toBe(true);
    const askMessage = askSnapshot.messages.find(
      (message) =>
        message.runId === groupAsk.runId &&
        message.blocks.some((block) => block.kind === "ask" && block.status !== "answered"),
    );
    expect(askMessage).toBeTruthy();
    await rpc(app, ada, "threads/answer", {
      groupId: group.id,
      runId: groupAsk.runId,
      messageId: askMessage!.id,
      answer: "Paris",
    });
    await waitForDatabase(async () => {
      const run = await prisma.run.findUnique({ where: { id: groupAsk.runId } });
      return run?.status === "completed";
    });
    const answerEvent = await prisma.event.findFirstOrThrow({
      where: {
        threadId: group.threadId,
        runId: groupAsk.runId,
        type: "thread.message.updated",
      },
      orderBy: { seq: "desc" },
    });
    expect(answerEvent.botId).toBe(botD.id);
    await prisma.$transaction([
      prisma.run.update({
        where: { id: concurrentRun.id },
        data: { status: "cancelled", completedAt: new Date() },
      }),
    ]);

    const replayNonce = `group-replay-${stamp}`;
    const firstSend = await rpc<ThreadSent>(app, ada, "threads/send", {
      groupId: group.id,
      text: "@BotA gather updates. @BotB compare them.",
      mentions: chips([botA.id, botB.id]),
      clientNonce: replayNonce,
    });
    // Both recipients must finish the send whose nonce will be replayed. Removing BotB
    // earlier can legitimately cancel its model turn before it consumes the fixture.
    for (const member of [botA, botB]) {
      const id = await groupRunOf(group.id, firstSend, member.id);
      await waitForDatabase(async () => (await prisma.run.findUnique({ where: { id } }))?.status === "completed");
    }
    // A separate, genuinely open turn must be cancelled when its member is removed.
    const staleRun = await prisma.run.create({
      data: {
        spaceId: botB.spaceId,
        botId: botB.id,
        threadId: group.threadId,
        userId: adaMe.userId,
        status: "running",
        trigger: "user",
      },
    });
    await rpc(app, ada, "groups/update", {
      groupId: group.id,
      botIds: [botA.id, botC.id, botD.id],
    });
    expect((await prisma.run.findUniqueOrThrow({ where: { id: staleRun.id } })).status).toBe(
      "cancelled",
    );
    const sentMessage = await prisma.message.findUniqueOrThrow({
      where: { threadId_clientNonce: { threadId: group.threadId, clientNonce: replayNonce } },
      select: { id: true },
    });
    await settledGroup(group.id);
    const runsOfSend = await prisma.run.count({ where: { sourceMessageId: sentMessage.id } });
    const replayedSend = await rpc<ThreadSent>(app, ada, "threads/send", {
      groupId: group.id,
      text: "this changed text must not create another message",
      clientNonce: replayNonce,
    });
    // The replay is the same message, not a second one.
    expect(replayedSend.seq).toBe(firstSend.seq);
    const replayMessage = await prisma.message.findUniqueOrThrow({
      where: { threadId_clientNonce: { threadId: group.threadId, clientNonce: replayNonce } },
      include: { sourceRuns: true },
    });
    // The message reached each chosen member's session once; the replay starts no other run.
    expect(replayMessage.id).toBe(sentMessage.id);
    expect(replayMessage.sourceRuns).toHaveLength(runsOfSend);
    expect(replayMessage.sourceRuns.every((run) => [botA.id, botB.id].includes(run.botId))).toBe(
      true,
    );
    expect(
      await prisma.message.count({ where: { threadId: group.threadId, clientNonce: replayNonce } }),
    ).toBe(1);
    const messageEvents = await prisma.event.findMany({
      where: { threadId: group.threadId, type: "thread.message.created" },
      select: { payload: true },
    });
    expect(
      messageEvents.filter(
        (event) => (event.payload as { messageId?: string } | null)?.messageId === replayMessage.id,
      ),
    ).toHaveLength(1);

    const crossThread = await rpc<ThreadSent>(app, ada, "threads/send", {
      botId: botC.id,
      text: "the same nonce is valid in a different thread",
      clientNonce: replayNonce,
    });
    expect(
      await prisma.message.count({
        where: { thread: { botId: botC.id }, clientNonce: replayNonce, seq: crossThread.seq },
      }),
    ).toBe(1);

    const attachmentText = "group attachment content";
    const artifact = await rpc<{ id: string }>(app, ada, "artifacts/create", {
      groupId: group.id,
      name: "group-note.txt",
      mimeType: "text/plain",
      contentBase64: Buffer.from(attachmentText).toString("base64"),
    });
    const attachedSent = await rpc<ThreadSent>(app, ada, "threads/send", {
      groupId: group.id,
      text: "@Research Writer inspect the attachment",
      mentions: chips([botD.id]),
      artifactIds: [artifact.id],
    });
    const attached = { runId: await groupRunOf(group.id, attachedSent, botD.id) };
    await waitForDatabase(async () => {
      const run = await prisma.run.findUnique({ where: { id: attached.runId } });
      return Boolean(run && ["completed", "failed", "cancelled"].includes(run.status));
    });
    expect(await prisma.run.findUniqueOrThrow({ where: { id: attached.runId } })).toMatchObject({
      botId: botD.id,
      status: "completed",
      error: null,
    });
    const downloaded = await rpc<{ contentBase64: string }>(app, ada, "artifacts/get", {
      groupId: group.id,
      artifactId: artifact.id,
    });
    expect(Buffer.from(downloaded.contentBase64, "base64").toString()).toBe(attachmentText);

    const artifactOwnerId = (
      await prisma.artifact.findUniqueOrThrow({ where: { id: artifact.id } })
    ).botId;
    if (!artifactOwnerId) throw new Error("Group artifact is missing its uploader");
    const remainingGroupBotIds = [botA.id, botC.id, botD.id].filter(
      (botId) => botId !== artifactOwnerId,
    );
    expect(remainingGroupBotIds).toHaveLength(2);
    await rpc(app, ada, "groups/update", {
      groupId: group.id,
      botIds: remainingGroupBotIds,
    });
    await rpc(app, ada, "bots/remove", { botId: artifactOwnerId, deleteMemories: true });
    expect(await prisma.artifact.findUniqueOrThrow({ where: { id: artifact.id } })).toMatchObject({
      botId: null,
      groupId: group.id,
    });
    const downloadedAfterUploaderRemoval = await rpc<{ contentBase64: string }>(
      app,
      ada,
      "artifacts/get",
      { groupId: group.id, artifactId: artifact.id },
    );
    expect(Buffer.from(downloadedAfterUploaderRemoval.contentBase64, "base64").toString()).toBe(
      attachmentText,
    );

    const archiveMember = await rpc<Bot>(app, ada, "bots/create", {
      name: "Archive Member",
      title: "",
      description: "",
      instructions: "",
      notifyOnFinish: true,
    });
    const archivePartner = await rpc<Bot>(app, ada, "bots/create", {
      name: "Archive Partner",
      title: "",
      description: "",
      instructions: "",
      notifyOnFinish: true,
    });
    const archiveGroup = await rpc<{ id: string }>(app, ada, "groups/create", {
      name: "Archive invariant",
      botIds: [archiveMember.id, archivePartner.id],
    });
    const archiveThread = await prisma.thread.findUniqueOrThrow({
      where: { groupId: archiveGroup.id },
      select: { id: true },
    });
    await rpc(app, ada, "bots/archive", { botId: archiveMember.id });
    expect(
      await prisma.chatGroup.findUniqueOrThrow({
        where: { id: archiveGroup.id },
        include: { members: true, thread: { select: { id: true } } },
      }),
    ).toMatchObject({
      members: expect.arrayContaining([
        expect.objectContaining({ botId: archiveMember.id }),
        expect.objectContaining({ botId: archivePartner.id }),
      ]),
      thread: archiveThread,
    });
    const groupsWhileUndersized = await rpc<Array<{ id: string }>>(app, ada, "groups/list");
    expect(groupsWhileUndersized.some((row) => row.id === archiveGroup.id)).toBe(false);
    await expect(rpc(app, ada, "threads/get", { groupId: archiveGroup.id })).rejects.toThrow();
    await expect(
      rpc(app, ada, "threads/send", {
        groupId: archiveGroup.id,
        text: "This hidden group must not run with one active member",
      }),
    ).rejects.toThrow();
    await rpc(app, ada, "bots/restore", { botId: archiveMember.id });
    const restoredArchiveGroup = await rpc<
      Array<{ id: string; members: Array<{ botId: string }> }>
    >(app, ada, "groups/list");
    expect(restoredArchiveGroup.find((row) => row.id === archiveGroup.id)?.members).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ botId: archiveMember.id }),
        expect.objectContaining({ botId: archivePartner.id }),
      ]),
    );
    const archiveThird = await rpc<Bot>(app, ada, "bots/create", {
      name: "Archive Third",
      title: "",
      description: "",
      instructions: "",
      notifyOnFinish: true,
    });
    await rpc(app, ada, "groups/update", {
      groupId: archiveGroup.id,
      botIds: [archiveMember.id, archivePartner.id, archiveThird.id],
    });
    await rpc(app, ada, "bots/archive", { botId: archiveMember.id });
    const dissolvingRun = await prisma.run.create({
      data: {
        spaceId: archivePartner.spaceId,
        botId: archivePartner.id,
        threadId: archiveThread.id,
        userId: adaMe.userId,
        status: "running",
        trigger: "user",
      },
    });
    await rpc(app, ada, "bots/remove", { botId: archiveThird.id, deleteMemories: true });
    expect(await prisma.chatGroup.findUnique({ where: { id: archiveGroup.id } })).toBeNull();
    expect(await prisma.run.findUnique({ where: { id: dissolvingRun.id } })).toBeNull();
    await rpc(app, ada, "bots/restore", { botId: archiveMember.id });
    expect(await prisma.chatGroup.findUnique({ where: { id: archiveGroup.id } })).toBeNull();

    const deletionPartner = await rpc<Bot>(app, ada, "bots/create", {
      name: "Deletion Partner",
      title: "",
      description: "",
      instructions: "",
      notifyOnFinish: true,
    });
    const deletionGroup = await rpc<{ id: string }>(app, ada, "groups/create", {
      name: "Deletion invariant",
      botIds: [botB.id, deletionPartner.id],
    });
    await expect(prisma.bot.delete({ where: { id: botB.id } })).rejects.toThrow();
    expect(await prisma.chatGroup.findUnique({ where: { id: deletionGroup.id } })).not.toBeNull();
    await rpc(app, ada, "bots/remove", { botId: botB.id, deleteMemories: true });
    expect(await prisma.chatGroup.findUnique({ where: { id: deletionGroup.id } })).toBeNull();

    await rpc(app, ada, "groups/remove", { groupId: group.id });
    expect(await prisma.artifact.findUnique({ where: { id: artifact.id } })).toBeNull();
    const remainingBotIds = (await rpc<Bot[]>(app, ada, "bots/list")).map((bot) => bot.id);
    expect(remainingBotIds).toEqual(
      expect.arrayContaining([
        ...remainingGroupBotIds,
        deletionPartner.id,
        archiveMember.id,
        archivePartner.id,
      ]),
    );
    expect(remainingBotIds).not.toContain(artifactOwnerId);
  });

  it("17: teach a task end to end", async () => {
    const working = keepWorking();
    const cookie = await signup(app, `teach-j-${stamp}@rakazo.test`, "Teach Ada", [
      working.step,
      reply("Running the taught skill with its saved playbook.", sees("Export weekly CRM list")),
      reply(
        "Running the taught skill Export weekly CRM list with its saved playbook.",
        sees("run Export weekly CRM list"),
      ),
    ]);
    const bot = await rpc<Bot>(app, cookie, "bots/create", {
      name: "Teacher",
      title: "",
      description: "",
      instructions: "",
      notifyOnFinish: true,
    });
    await rpc(app, cookie, "computer/boot", { botId: bot.id });
    await rpc(app, cookie, "computer/takeover", { botId: bot.id });
    // Starting to teach stops the run a message started.
    await rpc(app, cookie, "threads/send", { botId: bot.id, text: keepWorkingAsk });
    await working.opened;
    const skill = await rpc<{
      id: string;
      status: string;
      playbook: { steps: string[] };
      recording: { events: Array<{ kind: string }> };
    }>(app, cookie, "skills/start", {
      botId: bot.id,
      goal: "Export weekly CRM list",
    });
    expect(skill.status).toBe("recording");
    const stoppedRun = await prisma.run.findFirstOrThrow({
      where: { botId: bot.id, sourceMessage: { role: "user" } },
      orderBy: { createdAt: "desc" },
    });
    expect(stoppedRun.status).toBe("cancelled");
    await rpc(app, cookie, "computer/input", {
      botId: bot.id,
      kind: "pointer",
      payload: { x: 120, y: 40, button: "left", type: "click" },
    });
    await rpc(app, cookie, "computer/input", {
      botId: bot.id,
      kind: "key",
      payload: { key: "x" },
    });
    const blocked = await raw(app, cookie, "threads/send", {
      botId: bot.id,
      text: "please act now",
    });
    expect(blocked.status).toBeGreaterThanOrEqual(400);
    const stopped = await rpc<{
      status: string;
      playbook: { steps: string[] };
      recording: { events: Array<{ kind: string }>; snapshots: Array<{ summary: string }> };
    }>(app, cookie, "skills/stop", { skillId: skill.id });
    expect(stopped.status).toBe("draft");
    expect(stopped.playbook.steps.join(" ")).toMatch(/Click|120|40|x/i);
    expect(stopped.recording.events.some((event) => event.kind === "pointer")).toBe(true);
    expect(stopped.recording.snapshots.length).toBeGreaterThanOrEqual(2);
    const computerAfterStop = await rpc<{ controlHolder: string; controlBotId: string | null }>(
      app,
      cookie,
      "computer/status",
      { botId: bot.id },
    );
    expect(computerAfterStop.controlHolder).toBe("bot");
    expect(computerAfterStop.controlBotId).toBeNull();
    await rpc(app, cookie, "skills/updateDraft", {
      skillId: skill.id,
      name: "Export weekly CRM list",
      playbook: stopped.playbook,
    });
    const saved = await rpc<{ status: string; name: string }>(app, cookie, "skills/save", {
      skillId: skill.id,
      name: "Export weekly CRM list",
    });
    expect(saved.status).toBe("saved");
    const listed = await rpc<Array<{ id: string; name: string }>>(app, cookie, "skills/list", {
      botId: bot.id,
    });
    expect(listed.some((row) => row.id === skill.id)).toBe(true);
    // A test run is an input of the bot's session, as the skill's prompt.
    expect(await rpc(app, cookie, "skills/testRun", { skillId: skill.id })).toEqual({ ok: true });
    await settled(bot.id);
    await sendAndWait(app, cookie, bot.id, "run Export weekly CRM list");
    const messages = (await rpc<Snap>(app, cookie, "threads/get", { botId: bot.id })).messages;
    const botText = JSON.stringify(messages);
    expect(botText.toLowerCase()).toContain("taught skill");
  });

  it("18: teaching expiry auto-stops recording", async () => {
    const previousTtl = process.env.TEACH_RECORDING_TTL_MS;
    process.env.TEACH_RECORDING_TTL_MS = "1000";
    try {
      const cookie = await signup(app, `teach-exp-j-${stamp}@rakazo.test`, "Teach Exp Ada");
      const bot = await rpc<Bot>(app, cookie, "bots/create", {
        name: "Timer",
        title: "",
        description: "",
        instructions: "",
        notifyOnFinish: true,
      });
      await rpc(app, cookie, "computer/boot", { botId: bot.id });
      await rpc(app, cookie, "computer/takeover", { botId: bot.id });
      const skill = await rpc<{ id: string; status: string }>(app, cookie, "skills/start", {
        botId: bot.id,
        goal: "Timed demo",
      });
      await new Promise((resolve) => setTimeout(resolve, 1_500));
      const current = await rpc<{ status: string }>(app, cookie, "skills/get", {
        skillId: skill.id,
      });
      expect(["draft", "drafting"].includes(current.status)).toBe(true);
    } finally {
      if (previousTtl === undefined) delete process.env.TEACH_RECORDING_TTL_MS;
      else process.env.TEACH_RECORDING_TTL_MS = previousTtl;
    }
  });

  it("19: destination writes pause for approval before side effects", async () => {
    const againAsk = "write this to the destination crm as a note again";
    const cookie = await signup(app, `approval-j-${stamp}@rakazo.test`, "Approval", [
      ...destinationNote(crmAsk),
      call(
        DESTINATION_WRITE,
        { collection: "notes", title: "Rakazo result", body: againAsk },
        sees(againAsk),
      ),
      reply("Not written.", (request) =>
        expect(JSON.stringify(lastToolResult(request))).not.toContain("rec-"),
      ),
    ]);
    const bot = await rpc<Bot>(app, cookie, "bots/create", {
      name: "Chief",
      title: "",
      description: "",
      instructions: "",
      notifyOnFinish: true,
    });
    const recordsBefore = connector.records.length;
    await rpc(app, cookie, "approvalRules/set", {
      effect: "require_approval",
      matchKind: "tool",
      matchValue: "destination.write",
    });

    const shown = await sendAndWait(app, cookie, bot.id, crmAsk);
    expect(JSON.stringify(shown.messages)).toMatch(/review before/i);
    expect(connector.records).toHaveLength(recordsBefore);
    await pressCard(app, cookie, bot.id, shown, "allow");
    expect(connector.records.length).toBeGreaterThan(recordsBefore);
    const asked = await prisma.run.findUniqueOrThrow({ where: { id: shown.run.id } });
    expect(asked.prompt).toBe(crmAsk);

    const recordsAfterAllow = connector.records.length;
    const second = await sendAndWait(app, cookie, bot.id, againAsk);
    await pressCard(app, cookie, bot.id, second, "deny");
    expect(connector.records).toHaveLength(recordsAfterAllow);
    const deniedEffect = await prisma.externalEffect.findFirst({
      where: { runId: second.run.id, kind: "destination.write" },
    });
    expect(deniedEffect?.status).toBe("denied");
  });

  // Every outside write shows its card and runs only once confirmed (P17): an always-allow rule
  // and a broad review rule both leave the one card in place (hooks/before-tool-guards.ts).
  it("20: approval rules never skip a write's card, and each confirmed card writes once", async () => {
    const cookie = await signup(app, `always-j-${stamp}@rakazo.test`, "Always", [
      ...destinationNote(crmAsk),
      ...destinationNote(crmAsk),
    ]);
    const bot = await rpc<Bot>(app, cookie, "bots/create", {
      name: "Chief",
      title: "",
      description: "",
      instructions: "",
      notifyOnFinish: true,
    });
    const recordsBefore = connector.records.length;
    await rpc(app, cookie, "approvalRules/set", {
      effect: "always_allow",
      matchKind: "tool",
      matchValue: "destination.write",
    });
    const first = await sendAndWait(app, cookie, bot.id, crmAsk);
    expect(connector.records).toHaveLength(recordsBefore);
    await pressCard(app, cookie, bot.id, first, "allow");
    expect(connector.records).toHaveLength(recordsBefore + 1);

    await rpc(app, cookie, "approvalRules/set", {
      effect: "require_approval",
      matchKind: "connector",
      matchValue: "destination.write",
    });
    const second = await sendAndWait(app, cookie, bot.id, crmAsk);
    expect(connector.records).toHaveLength(recordsBefore + 1);
    const cards = second.messages.filter(
      (message) =>
        message.runId === second.run.id &&
        message.blocks.some((block) => block.kind === "ask" && "approvalEffectId" in block),
    );
    expect(cards).toHaveLength(1);
    await pressCard(app, cookie, bot.id, second, "allow");
    expect(connector.records).toHaveLength(recordsBefore + 2);
  });

  it("21: routine destination writes pause on the same approval card", async () => {
    const cookie = await signup(
      app,
      `routine-approval-j-${stamp}@rakazo.test`,
      "Routine Approval",
      [...destinationNote(crmAsk)],
    );
    const bot = await rpc<Bot>(app, cookie, "bots/create", {
      name: "Chief",
      title: "",
      description: "",
      instructions: "",
      notifyOnFinish: true,
    });
    await rpc(app, cookie, "approvalRules/set", {
      effect: "require_approval",
      matchKind: "tool",
      matchValue: "destination.write",
    });
    const routine = await rpc<{ id: string }>(app, cookie, "routines/create", {
      botId: bot.id,
      name: "Send note",
      prompt: crmAsk,
      crons: ["0 9 * * 1"],
      timezone: "UTC",
      notify: false,
      active: false,
    });
    const recordsBefore = connector.records.length;
    await rpc(app, cookie, "routines/testRun", { routineId: routine.id });
    await settled(bot.id);
    const waiting = await rpc<Snap>(app, cookie, "threads/get", { botId: bot.id });
    expect(connector.records).toHaveLength(recordsBefore);
    await pressCard(app, cookie, bot.id, waiting, "allow");
    expect(connector.records.length).toBeGreaterThan(recordsBefore);
  });

  it("22: a routine schedule with any malformed or mixed one-shot cron is rejected", async () => {
    const cookie = await signup(app, `routine-crons-j-${stamp}@rakazo.test`, "Routine Crons");
    const bot = await rpc<Bot>(app, cookie, "bots/create", {
      name: "Scheduler",
      title: "",
      description: "",
      instructions: "",
      notifyOnFinish: true,
    });
    const partiallyInvalid = await raw(app, cookie, "routines/create", {
      botId: bot.id,
      name: "Bad schedule",
      prompt: "check the fixture",
      crons: ["0 9 * * *", "not-a-cron"],
      timezone: "UTC",
      notify: false,
      active: true,
    });
    expect(partiallyInvalid.status).toBeGreaterThanOrEqual(400);
    const mixedOneShot = await raw(app, cookie, "routines/create", {
      botId: bot.id,
      name: "Mixed schedule",
      prompt: "check the fixture",
      crons: ["@once", "0 9 * * *"],
      timezone: "UTC",
      notify: false,
      active: false,
    });
    expect(mixedOneShot.status).toBeGreaterThanOrEqual(400);
  });

  it("23: never-run one-shot templates can be armed with a future runAt", async () => {
    const cookie = await signup(app, `once-arm-j-${stamp}@rakazo.test`, "Once Arm");
    const me = await rpc<Me>(app, cookie, "me");
    const bot = await rpc<Bot>(app, cookie, "bots/create", {
      name: "Once Bot",
      title: "",
      description: "",
      instructions: "",
      notifyOnFinish: true,
    });
    const routine = await prisma.routine.create({
      data: {
        spaceId: me.spaceId,
        userId: me.userId,
        botId: bot.id,
        name: "Remind once",
        prompt: "Ping me once",
        crons: ["@once"],
        timezone: "UTC",
        notify: true,
        active: false,
        nextRunAt: null,
      },
    });

    const withoutTime = await raw(app, cookie, "routines/update", {
      routineId: routine.id,
      active: true,
    });
    expect(withoutTime.status).toBeGreaterThanOrEqual(400);

    const runAt = new Date(Date.now() + 120_000).toISOString();
    const armed = await rpc<{ active: boolean; nextRunAt: string | null }>(
      app,
      cookie,
      "routines/update",
      {
        routineId: routine.id,
        active: true,
        runAt,
      },
    );
    expect(armed.active).toBe(true);
    expect(armed.nextRunAt).toBe(runAt);

    await prisma.routine.update({
      where: { id: routine.id },
      data: { active: false, nextRunAt: null, lastRunAt: new Date() },
    });
    const afterFire = await raw(app, cookie, "routines/update", {
      routineId: routine.id,
      active: true,
      runAt: new Date(Date.now() + 180_000).toISOString(),
    });
    expect(afterFire.status).toBeGreaterThanOrEqual(400);

    await prisma.routine.update({
      where: { id: routine.id },
      data: { active: false, nextRunAt: null, lastRunAt: null },
    });
    await rpc(app, cookie, "bots/archive", { botId: bot.id });
    const whileArchived = await raw(app, cookie, "routines/update", {
      routineId: routine.id,
      active: true,
      runAt: new Date(Date.now() + 180_000).toISOString(),
    });
    expect(whileArchived.status).toBe(404);
    await expect(
      prisma.routine.findUniqueOrThrow({ where: { id: routine.id } }),
    ).resolves.toMatchObject({ active: false, nextRunAt: null });

    // A routine that is somehow active on an archived bot is re-paused, not run.
    const dueAt = new Date(Date.now() - 1_000);
    await prisma.routine.update({
      where: { id: routine.id },
      data: { active: true, nextRunAt: dueAt },
    });
    await executor.wakeRoutine(routine.id, dueAt.toISOString());
    await expect(
      prisma.routine.findUniqueOrThrow({ where: { id: routine.id } }),
    ).resolves.toMatchObject({ active: false, nextRunAt: null, lastRunAt: null });
    await expect(prisma.run.count({ where: { routineId: routine.id } })).resolves.toBe(0);
  });

  // Creating a space is an internal action: a built-in's one-time decision runs without a card
  // (hooks/before-tool-guards.ts `cardlessOutsideSends`; P17 cards are for outside sends).
  it("24: chat creates a space when asked, without a card", async () => {
    const spaceAsk = "create a space named Customer support";
    const cookie = await signup(app, `space-chat-j-${stamp}@rakazo.test`, "Space Chat", [
      call("create_space", { name: "Customer support" }, sees(spaceAsk)),
      reply("Created the Customer support space.", (request) =>
        expect(lastToolResult(request)).toMatchObject({ ok: true, name: "Customer support" }),
      ),
    ]);
    const me = await rpc<Me>(app, cookie, "me");
    const bot = await rpc<Bot>(app, cookie, "bots/create", {
      name: "Chief",
      title: "",
      description: "",
      instructions: "",
      notifyOnFinish: true,
    });
    const membershipsBefore = await prisma.spaceMember.count({ where: { userId: me.userId } });
    const snap = await sendAndWait(app, cookie, bot.id, spaceAsk);
    expect(snap.messages.flatMap((message) => message.blocks).some((b) => b.kind === "ask")).toBe(
      false,
    );
    const navigation = await rpc<{ spaces: Array<{ name: string }> }>(app, cookie, "spaces/list");
    expect(navigation.spaces.map((space) => space.name)).toContain("Customer support");
    expect(await prisma.spaceMember.count({ where: { userId: me.userId } })).toBe(
      membershipsBefore + 1,
    );
  });
});

type Me = { spaceId: string; userId: string; canChooseHostComputer: boolean };
type Bot = {
  id: string;
  name: string;
  title: string;
  description: string;
  instructions: string;
  notifyOnFinish: boolean;
  color: string;
  pinned: boolean;
  sectionId: string | null;
  unread: boolean;
  computerMode: "team" | "dedicated";
  parentBotId?: string | null;
  spawnKey?: string | null;
};
/** Bots this journey made: every new account also gets the recruiting crew. */
function ownBotNames(bots: Bot[]) {
  return bots
    .filter((bot) => !bot.spawnKey?.startsWith("recruiting:"))
    .map((bot) => bot.name)
    .sort();
}
type Snap = {
  messages: Array<{
    id: string;
    seq: number;
    runId?: string | null;
    blocks: Array<{ kind?: string; status?: string; answer?: string; actions?: unknown[] }>;
  }>;
  run: { id: string; status: string } | null;
  activeRuns?: Array<{ id: string; status: string }>;
};

/**
 * Signs an account up, hands it the deployment owner's seat (it builds its own bots) and connects
 * its model: an emulator answering each bot's creation intro and then `steps`, in order.
 */
async function signup(app: App, email: string, name: string, steps: ModelEmulatorStep[] = []) {
  const res = await app.request("/api/auth/sign-up/email", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      origin: "http://127.0.0.1:5173",
    },
    body: JSON.stringify({ email, password: "password12", name }),
  });
  if (res.status >= 400) {
    throw new Error(`signup failed ${res.status}: ${await res.text()}`);
  }
  // The new account is the one the scenario builds bots and spaces with.
  if (botIntroHarness) await makeDeploymentOwner(botIntroHarness, email);
  const cookie = sessionCookieHeader(res);
  const model = await startModelEmulator({
    apiKey: `journey-model-${email}`,
    introReply: "Ready.",
    steps,
  });
  models.set(cookie, model);
  await rpc(app, cookie, "models/connect", model.connection);
  return cookie;
}

/** Keeps a bot on the account's emulator after another model connection is saved. */
async function pinModel(app: App, cookie: string, botId: string) {
  const model = models.get(cookie);
  if (!model) throw new Error("account has no model");
  await rpc(app, cookie, "bots/update", {
    botId,
    modelProvider: model.model.provider,
    modelId: model.model.id,
  });
}

/** Waits until the bot's session has taken every input and none of its runs is live. */
async function settled(botId: string) {
  if (!botIntroHarness) throw new Error("app not started");
  await waitForBotIntro(botIntroHarness, botId);
}

/** Hands the deployment owner's seat back to an account that builds after another signed up. */
async function owner(email: string) {
  if (botIntroHarness) await makeDeploymentOwner(botIntroHarness, email);
}

/** Mention chips for these bots, as the composer sends them. */
function chips(botIds: string[]) {
  return botIds.map((id) => ({ kind: "bot" as const, id }));
}

/** Sends a chat message and returns the run its bot's session started for it. */
async function sendRun(
  app: App,
  cookie: string,
  botId: string,
  input: { text: string; clientNonce?: string },
): Promise<string> {
  const sent = await rpc<ThreadSent>(app, cookie, "threads/send", { botId, ...input });
  if (!botIntroHarness) throw new Error("app not started");
  return runOfSend(botIntroHarness as never, sent, { botId });
}

async function raw(app: App, cookie: string, proc: string, body: unknown = {}) {
  return app.request(`/rpc/${proc}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      cookie,
      origin: "http://127.0.0.1:5173",
    },
    body: JSON.stringify({ json: body }),
  });
}

async function rpc<T>(app: App, cookie: string, proc: string, body: unknown = {}): Promise<T> {
  const res = await raw(app, cookie, proc, body);
  const text = await res.text();
  let parsed: { json?: T; error?: { message?: string } };
  try {
    parsed = JSON.parse(text) as { json?: T; error?: { message?: string } };
  } catch {
    throw new Error(`${proc} ${res.status}: ${text}`);
  }
  if (res.status >= 400 || parsed.error) {
    throw new Error(`${proc} ${res.status}: ${parsed.error?.message ?? text}`);
  }
  return waitForBotIntroFromCreate(botIntroHarness, proc, parsed.json as T);
}

/** Presses the newest send card in a bot's thread and waits for the bot to take the press. */
async function pressCard(
  app: App,
  cookie: string,
  botId: string,
  snap: Snap,
  answer: "allow" | "deny",
) {
  const card = [...snap.messages]
    .reverse()
    .find((message) =>
      message.blocks.some(
        (block) =>
          block.kind === "ask" &&
          typeof (block as { approvalEffectId?: unknown }).approvalEffectId === "string",
      ),
    );
  if (!card?.runId) throw new Error("no send card in the thread");
  await rpc(app, cookie, "threads/answer", {
    botId,
    runId: card.runId,
    messageId: card.id,
    answer,
  });
  await settled(botId);
}

async function waitFor(app: App, cookie: string, botId: string, pred: (snap: Snap) => boolean) {
  const start = Date.now();
  let last: Snap | null = null;
  while (Date.now() - start < 20_000) {
    last = await rpc<Snap>(app, cookie, "threads/get", { botId });
    if (pred(last)) return last;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`timeout waiting for thread: ${JSON.stringify(last)}`);
}

async function waitForDatabase(pred: () => Promise<boolean>) {
  const start = Date.now();
  while (Date.now() - start < 10_000) {
    if (await pred()) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error("timeout waiting for database state");
}
