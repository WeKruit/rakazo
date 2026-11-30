import { AsyncResource } from "node:async_hooks";
import { spawn } from "node:child_process";
import { createHash, randomUUID, type UUID } from "node:crypto";
import { mkdirSync, symlinkSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  type EffortLevel,
  type ModelUsage,
  query,
  type SDKUserMessage,
} from "@anthropic-ai/claude-agent-sdk";
import {
  RECRUITING_DEFAULT_BOTS,
  RUN_COST_LIMIT_USD,
  RUN_WALL_CLOCK_LIMIT_MS,
  redactSecrets,
} from "@rakazo/core";
import {
  acquireSessionLease,
  type ConversationSessionKey,
  markSessionInputDelivered,
  pendingSessionInputs,
  recordTypedCardAnswers,
  releaseSessionLease,
  renewSessionLease,
  sessionTopic,
} from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import { closeUnusedCardConfirmations, offerCardConfirmation } from "../send-confirmation.js";
import { openClaudePeer } from "./claude-peers.js";
import {
  type ClaudeCardAnswer,
  type ClaudeToolRun,
  createClaudeToolServer,
  listenClaudeTools,
} from "./claude-tool-server.js";
import { claudeTranscript } from "./claude-transcript.js";
import { prismaCatchupSource, roomCatchup } from "./room-catchup.js";
import { createRunProjection, publishMessage, recordRunUsage } from "./run-projection.js";
import { runApprovedCall, runInputOf, type SessionDriverDeps } from "./session-driver.js";
import {
  inputMessage,
  SESSION_HOST_TIMING,
  type SessionHostOutcome,
  type SessionInputRow,
} from "./session-host.js";
import {
  loadSessionConfig,
  RECRUITING_CLAUDE_MODEL,
  recruitingClaudeEffort,
} from "./session-load.js";

const STATE = "claude-agent-sdk";
type Source = {
  messageId: string;
  originalRequestId?: string | null;
  words?: string;
};
type Input = SessionInputRow & {
  payload: {
    runId?: string;
    text?: string;
    originalRequestId?: string;
  } & ClaudeCardAnswer;
};
type Run = {
  id: string;
  input?: Input;
  source?: Source;
  answer?: ClaudeCardAnswer;
};
type Peer = Awaited<ReturnType<typeof openClaudePeer>>;

function modelEnvironment(peer: Peer) {
  const env: Record<string, string | undefined> = {
    PATH: process.env.PATH,
    LANG: process.env.LANG,
    HOME: peer.configDir,
    CLAUDE_CONFIG_DIR: peer.configDir,
    XDG_RUNTIME_DIR: peer.runtimeDir,
    ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY,
    ANTHROPIC_DEFAULT_SONNET_MODEL: RECRUITING_CLAUDE_MODEL,
    ANTHROPIC_DEFAULT_OPUS_MODEL: RECRUITING_CLAUDE_MODEL,
    ANTHROPIC_DEFAULT_HAIKU_MODEL: RECRUITING_CLAUDE_MODEL,
    CLAUDE_CODE_SUBAGENT_MODEL: RECRUITING_CLAUDE_MODEL,
    // A deployment may connect Claude through its existing authenticated gateway.
    ANTHROPIC_BASE_URL: process.env.ANTHROPIC_BASE_URL,
    SSL_CERT_FILE: process.env.SSL_CERT_FILE,
    NODE_EXTRA_CA_CERTS: process.env.NODE_EXTRA_CA_CERTS,
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    CLAUDE_CODE_DISABLE_OFFICIAL_MARKETPLACE_AUTOINSTALL: "1",
  };
  if (!env.ANTHROPIC_API_KEY)
    throw new Error("The recruiting runtime needs its configured Anthropic credential.");
  return env;
}

export async function driveClaudeRecruitingSession(
  deps: SessionDriverDeps,
  key: ConversationSessionKey & { sessionId: string },
  signal: AbortSignal,
): Promise<SessionHostOutcome> {
  const db = deps.prisma;
  const lease = await acquireSessionLease(db, key.sessionId, `${deps.workerId}:${randomUUID()}`);
  if (!lease) return "not_owner";
  const controller = new AbortController();
  const allSignals = AbortSignal.any([controller.signal, signal]);
  const queue: SDKUserMessage[] = [];
  const submitted = new Map<string, Input>();
  const seenWhenConsumed = new Map<string, number>();
  let resumeInput: Input | undefined;
  let humanDecisionSent = false;
  let humanDecisionConsumed = false;
  const inputWritten = new Map<string, () => void>();
  let wake: (() => void) | undefined;
  let scheduleTimer: ReturnType<typeof setInterval> | undefined;
  let heartbeat: ReturnType<typeof setInterval> | undefined;
  let turnTimeout: ReturnType<typeof setTimeout> | undefined;
  let unsub: (() => void) | undefined;
  let client: ReturnType<typeof query> | undefined;
  let effort: EffortLevel | undefined;
  let peer: Peer | undefined;
  let toolEndpoint: Awaited<ReturnType<typeof listenClaudeTools>> | undefined;
  let skillsDir: string | undefined;
  let lastActivity = Date.now();
  let run: Run | undefined;
  let openingRun: Promise<void> | undefined;
  let admittingPeer: Promise<void> | undefined;
  let outcome: SessionHostOutcome = "released";
  let fatal: Error | undefined;
  let pumping: Promise<void> | undefined;
  let closing = false;
  const close = () => {
    closing = true;
    wake?.();
    client?.close();
    for (const settled of inputWritten.values()) settled();
  };
  const onAbort = () => close();
  allSignals.addEventListener("abort", onAbort, { once: true });
  const secrets = [
    ...(deps.secrets ?? []),
    ...(process.env.ANTHROPIC_API_KEY ? [process.env.ANTHROPIC_API_KEY] : []),
  ];
  const projection = createRunProjection({ ...deps.projection, prisma: db, secrets }, key);
  function fail(error: unknown) {
    fatal ??= error instanceof Error ? error : new Error(String(error));
    close();
  }
  const start = async (r: Run, configureEffort = true) => {
    run = r;
    lastActivity = Date.now();
    clearTimeout(turnTimeout);
    turnTimeout = setTimeout(
      () => fail(new Error("The recruiting run reached its time limit.")),
      RUN_WALL_CLOCK_LIMIT_MS,
    );
    openingRun = projection.openRun(r.id, {
      ...(r.input
        ? runInputOf(r.input)
        : { trigger: "bot_message", sourceMessageId: r.source?.messageId }),
      model: { provider: "anthropic", id: RECRUITING_CLAUDE_MODEL },
    });
    await openingRun;
    if (configureEffort) {
      const next = await recruitingClaudeEffort(
        { ...deps.load, prisma: db },
        key,
        r.input?.trigger ?? "bot_message",
      );
      if (next !== effort) {
        if (client) await client.applyFlagSettings({ effortLevel: next ?? null });
        effort = next;
      }
    }
    return r;
  };
  const finish = async (error?: Error) => {
    if (!run) return;
    const id = run.id;
    await projection.finishRun(id, error && new Error(redactSecrets(error.message, secrets)));
    await closeUnusedCardConfirmations(db, key, id);
    await deps.runner.operations?.end(id);
    await deps
      .afterRun?.(id)
      .catch((error) => getLogger().error("recruiting.sdk.after_run", error, { runId: id }));
    run = undefined;
    clearTimeout(turnTimeout);
  };
  const getKey = (name: string) => ({
    sessionId: key.sessionId,
    namespace: STATE,
    key: name,
  });
  const getValue = async (name: string) =>
    (
      await db.sessionValue.findUnique({
        where: { sessionId_namespace_key: getKey(name) },
      })
    )?.value;
  const setValue = async (name: string, value: unknown) => {
    const json = JSON.parse(JSON.stringify(value));
    await db.$transaction(async (tx) => {
      const held = await tx.conversationSession.updateMany({
        where: {
          id: key.sessionId,
          leaseFence: lease.fence,
          leaseOwner: lease.workerId,
        },
        data: { nextSeq: { increment: 1 } },
      });
      if (!held.count) throw new Error("The recruiting session lost its lease.");
      if (value === null) {
        await tx.sessionValue.deleteMany({ where: getKey(name) });
        return;
      }
      const { nextSeq: seq } = await tx.conversationSession.findUniqueOrThrow({
        where: { id: key.sessionId },
        select: { nextSeq: true },
      });
      await tx.sessionValue.upsert({
        where: { sessionId_namespace_key: getKey(name) },
        create: { ...getKey(name), value: json, seq },
        update: { value: json, seq },
      });
    });
  };
  async function mark(input: Input, operationId: string) {
    await markSessionInputDelivered(db, lease!, input.id, {
      operationId,
      piEntryId: input.id,
    });
    submitted.delete(input.id);
    const seen = seenWhenConsumed.get(input.id);
    if (seen !== undefined) {
      await setValue("seen", seen);
      seenWhenConsumed.delete(input.id);
    }
  }
  async function* inputs() {
    while (!closing && !allSignals.aborted) {
      if (!queue.length)
        await new Promise<void>((resolve) => {
          wake = resolve;
        });
      while (queue.length) {
        const next = queue.shift()!;
        yield next;
        if (next.uuid) {
          inputWritten.get(next.uuid)?.();
          inputWritten.delete(next.uuid);
        }
      }
    }
  }
  try {
    const config = await loadSessionConfig(
      {
        ...deps.load,
        prisma: db,
        runner: deps.runner,
        registerSecrets: (values) => secrets.push(...values),
        trigger: () => run?.input?.trigger ?? "user",
      },
      key,
      "claude",
    );
    const hasTranscript = Boolean(
      await db.sessionEntry.findFirst({
        where: {
          sessionId: key.sessionId,
          type: "claude",
          customType: "",
          OR: [
            { body: { path: ["type"], equals: "user" } },
            { body: { path: ["type"], equals: "assistant" } },
          ],
        },
        select: { id: true },
      }),
    );
    const savedNativeSession = await getValue("nativeSessionId");
    peer = await openClaudePeer({
      ...key,
      prisma: db,
      nativeSessionId:
        typeof savedNativeSession === "string"
          ? (savedNativeSession as UUID)
          : hasTranscript
            ? undefined
            : randomUUID(),
      dataDir: deps.dataDir ?? ".rakazo",
      wake: (id) => deps.load.events.wakeSessions([id]),
      notify: (threadId, seq) => deps.projection.events.notify(threadId, seq),
    });
    const endpoint = peer;
    if (!savedNativeSession) await setValue("nativeSessionId", peer.nativeSessionId);
    const deferred = (await getValue("deferred")) as {
      id: string;
      effectId?: string;
      runId?: string;
      cursor?: string;
      interleaved?: boolean;
    } | null;
    const priorUsage = ((await getValue("usage")) ?? {}) as Record<string, ModelUsage>;
    const pending = () => pendingSessionInputs(db, key.sessionId) as unknown as Promise<Input[]>;
    const source = async (input: Input): Promise<Source | undefined> => {
      if (!input.messageId) return undefined;
      const cardRun =
        input.kind === "cardAnswer" && input.payload.runId
          ? await db.run.findFirst({
              where: {
                id: input.payload.runId,
                threadId: key.threadId,
                botId: key.botId,
              },
              select: { sourceMessageId: true },
            })
          : null;
      return {
        messageId: input.messageId,
        originalRequestId: cardRun?.sourceMessageId ?? input.payload.originalRequestId,
        words: input.payload.text,
      };
    };
    const humanForCard = (i: Input) =>
      i.kind === "cardAnswer"
        ? i.payload.toolCallId === deferred?.id ||
          Boolean(i.payload.effectId && i.payload.effectId === deferred?.effectId)
        : i.kind === "message" &&
          i.trigger === "user" &&
          !!i.messageId &&
          !(i.payload as { internal?: boolean }).internal;
    const queued = await pending();
    // A crash after persisting a native deferral but before acknowledging the originating
    // input is recoverable: the durable card proves this exact input has already run.
    const parkedOriginal = deferred?.runId && queued.find((i) => i.id === deferred.runId);
    if (parkedOriginal) await mark(parkedOriginal, parkedOriginal.id);
    const first = queued.find(
      (i) => i !== parkedOriginal && (deferred ? humanForCard(i) : i.kind !== "stop"),
    );
    const parked = Boolean(deferred && !first);
    if (first && deferred) {
      resumeInput = first;
      const answer: ClaudeCardAnswer =
        first.kind === "cardAnswer"
          ? { ...first.payload }
          : {
              toolCallId: deferred.id,
              effectId: deferred.effectId,
              text: first.payload.text,
              typed: true,
            };
      if (
        first.kind === "cardAnswer" &&
        answer.effectId &&
        !answer.toolCallId &&
        answer.effectId === deferred.effectId
      )
        answer.toolCallId = deferred.id;
      if (first.kind === "cardAnswer" && answer.effectId && answer.approved) {
        const row = await db.externalEffect.findFirst({
          where: {
            id: answer.effectId,
            spaceId: key.spaceId,
            run: {
              userId: key.userId,
              threadId: key.threadId,
              botId: key.botId,
            },
          },
          select: { result: true },
        });
        const draft = (row?.result as { mailReplyApproval?: Record<string, unknown> } | undefined)
          ?.mailReplyApproval;
        if (draft)
          answer.approvedDraft = {
            body: draft.body,
            cc: draft.cc,
            to: draft.to,
            subject: draft.subject,
          };
      }
      if (answer.typed && !answer.effectId && answer.text) {
        const seq = await recordTypedCardAnswers(db, key, {
          text: answer.text,
          toolCallIds: [deferred.id],
        });
        if (seq !== null) await deps.projection.events.notify(key.threadId, seq);
      }
      await start({
        id: first.id,
        input: first,
        source: await source(first),
        answer,
      });
      if (answer.typed && deferred.effectId && first.messageId)
        await offerCardConfirmation(db, key, {
          runId: first.id,
          messageId: first.messageId,
          effectIds: [deferred.effectId],
        });
    }
    async function recordInterleavedTurn() {
      if (parked && deferred && !deferred.interleaved) {
        deferred.interleaved = true;
        await setValue("deferred", deferred);
      }
    }
    const effective = async (): Promise<ClaudeToolRun> => {
      // SDK hooks execute concurrently with user/peer stream consumption. A published
      // in-memory turn is not writable until its scoped run transaction commits.
      await admittingPeer;
      await openingRun;
      if (!run) throw new Error("A native tool call has no authenticated conversation turn.");
      const current = run;
      return {
        id: current.id,
        showRole: (role) =>
          publishMessage(
            { prisma: db, events: deps.projection.events },
            {
              ...key,
              id: current.id,
              trigger: current.input?.trigger ?? "bot_message",
            },
            "bot",
            [{ kind: "role_link", ...role }],
            undefined,
            "open-role:" + role.groupId,
          ),
        signal: allSignals,
        pauseApproval: async (effectId) => {
          const paused = await deps.load.events.pauseRunForInput({
            ...key,
            runId: current.id,
            blocks: [],
            existingApprovalEffectId: effectId,
          });
          if (
            !paused &&
            !(await db.externalEffect.count({
              where: {
                id: effectId,
                spaceId: key.spaceId,
                runId: current.id,
                status: { in: ["approved", "denied"] },
              },
            }))
          )
            throw new Error("This approval card no longer has an active recruiting run.");
        },
        answer: current.answer,
        async recordRecruiterDecision() {
          if (humanDecisionSent || !current.input || !current.answer) return;
          const answer = current.answer;
          const text = answer.typed
            ? answer.text
            : JSON.stringify({
                source: "recruiter_card",
                approved: answer.approved === true,
                originalToolCallId: answer.toolCallId,
                ...(answer.approvedDraft ? { draft: answer.approvedDraft } : {}),
              });
          if (!text) return;
          humanDecisionSent = true;
          const written = new Promise<void>((resolve) =>
            inputWritten.set(current.input!.id, resolve),
          );
          queue.push({
            type: "user",
            uuid: current.input.id as UUID,
            session_id: endpoint.nativeSessionId,
            parent_tool_use_id: null,
            origin: { kind: "human" },
            ...(answer.typed ? { priority: "next" as const } : { shouldQuery: false }),
            client_composed: true,
            message: { role: "user", content: text },
          });
          wake?.();
          await written;
        },
        runApproved: async (effectId) => {
          if (!current.input || current.answer?.effectId !== effectId || !current.answer.approved)
            throw new Error("This approval does not address the original action.");
          return runApprovedCall(
            {
              prisma: db,
              services: deps.runner.services,
              config: { ...config, toolContext: config.toolContext },
              signal: allSignals,
            },
            current.id,
            current.input,
            effectId,
          );
        },
        started: (name, id, args) => projection.startTool(current.id, name, id, args),
        ended: (name, id, result, isError) =>
          projection.endTool(current.id, name, id, result, isError),
      };
    };
    const tools = createClaudeToolServer(
      config,
      db,
      lease.fence,
      effective,
      endpoint,
      () => run?.source,
    );
    toolEndpoint = await listenClaudeTools(tools.server);
    const add = async (i: Input, skip: ReadonlySet<string>) => {
      if (i.id === resumeInput?.id || submitted.has(i.id)) return;
      if (i.kind === "stop") {
        if (run?.id === (i.payload as { runId?: string }).runId || !i.payload?.runId)
          await client?.interrupt();
        await mark(i, run?.id ?? i.id);
        return;
      }
      if (i.kind === "cardAnswer" && !deferred) {
        // A card issued by an older worker/driver remains actionable via its saved exact request and account.
        if (i.payload.approved && i.payload.effectId)
          await offerCardConfirmation(db, key, {
            runId: run?.id ?? i.id,
            effectIds: [i.payload.effectId],
            press: true,
          });
      }
      if (parked) await recordInterleavedTurn();
      if (!run)
        await start({
          id: parked && deferred?.runId ? deferred.runId : i.id,
          input: i,
          source: await source(i),
        });
      else if (i.messageId) await deps.runner.operations?.steered(run.id, i.messageId);
      const seen = await getValue("seen");
      const caught = await roomCatchup(prismaCatchupSource(db), key, {
        messageId: i.messageId,
        seen: typeof seen === "number" ? seen : null,
        skip,
      });
      const human = inputMessage(i);
      const facts = await config.runFacts([human], allSignals, async () => false);
      const prior = [...caught.messages, ...facts].flatMap((m) =>
        m.role === "user"
          ? typeof m.content === "string"
            ? [m.content]
            : m.content.flatMap((p) => (p.type === "text" ? [p.text] : []))
          : [],
      );
      let legacyAnswer: unknown;
      if (i.kind === "cardAnswer" && i.payload.effectId && i.payload.approved && !deferred) {
        legacyAnswer = await runApprovedCall(
          {
            prisma: db,
            services: deps.runner.services,
            config,
            signal: allSignals,
          },
          run!.id,
          i,
          i.payload.effectId,
        );
      }
      const text = i.payload.text ?? "";
      const context =
        prior.length || legacyAnswer
          ? [
              {
                type: "text" as const,
                text: JSON.stringify({
                  conversationContext: prior,
                  resolvedCard: legacyAnswer,
                }),
              },
            ]
          : [];
      submitted.set(i.id, i);
      queue.push({
        type: "user",
        uuid: i.id as UUID,
        session_id: endpoint.nativeSessionId,
        parent_tool_use_id: null,
        ...(i.trigger === "user" && i.messageId && !(i.payload as { internal?: boolean }).internal
          ? { origin: { kind: "human" as const } }
          : {}),
        message: {
          role: "user",
          content: [...context, { type: "text", text }],
        },
      });
      seenWhenConsumed.set(i.id, caught.seenThrough);
      wake?.();
    };
    const pump = () => {
      if (pumping || closing) return;
      pumping = (async () => {
        const rows = await pending();
        const skip = new Set(rows.flatMap((i) => (i.messageId ? [i.messageId] : [])));
        for (const row of rows) {
          if (closing || allSignals.aborted) return;
          // The CLI replays the blocked tool as the first turn on resume. Injecting another
          // message before this result makes the provider see a synthetic missing-tool error.
          if (resumeInput && row.id !== resumeInput.id && row.kind !== "stop") continue;
          if (parked && humanForCard(row)) {
            // Wake the worker anew so its native resume reads this exact human card answer.
            close();
            return;
          }
          // When the SDK is about to suspend a call, the next input resumes it in a fresh client.
          if (!resumeInput && run && !submitted.has(row.id) && row.kind === "cardAnswer") continue;
          if (
            !resumeInput &&
            run &&
            !submitted.has(row.id) &&
            row.kind !== "stop" &&
            (await db.run.count({
              where: { id: run.id, status: "waiting_input" },
            }))
          )
            continue;
          await add(row, skip);
        }
      })()
        .catch(fail)
        .finally(() => {
          pumping = undefined;
        });
    };
    const heartbeatNow = async () => {
      if (!(await renewSessionLease(db, lease))) {
        outcome = "lease_lost";
        controller.abort();
        return;
      }
      pump();
      if (!run && !submitted.size && Date.now() - lastActivity >= SESSION_HOST_TIMING.idleEvictMs)
        close();
    };
    heartbeat = setInterval(() => {
      void heartbeatNow().catch(fail);
    }, SESSION_HOST_TIMING.renewMs);
    skillsDir = await mkdtemp(join(peer.cwd, "skills-"));
    for (const skill of config.skills) {
      const slug =
        skill.name
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, "-")
          .replace(/^-|-$/g, "") || createHash("sha256").update(skill.name).digest("hex");
      const dir = join(skillsDir, "skills", slug);
      await mkdir(dir, { recursive: true, mode: 0o700 });
      await writeFile(
        join(dir, "SKILL.md"),
        `---\nname: ${JSON.stringify(slug)}\ndescription: ${JSON.stringify(skill.description)}\n---\n${skill.content}\n`,
        { mode: 0o600 },
      );
    }
    const addresses = await endpoint.addresses();
    const roleAgent = endpoint.recruiting && endpoint.title !== "kruit";
    const specialists = roleAgent
      ? Object.fromEntries(
          RECRUITING_DEFAULT_BOTS.filter((bot) => bot.key !== "main").map((bot) => [
            bot.key,
            {
              description: bot.description,
              prompt: bot.instructions,
              model: "inherit",
              tools: [
                "Skill",
                ...config.toolSet.tools
                  .filter((t) => {
                    const def = config.toolSet.byName.get(config.storedToolName(t.name));
                    return (
                      def?.effect === "read" && (bot.tools as readonly string[]).includes(def.name)
                    );
                  })
                  .map((t) => "mcp__recruiting__" + t.name),
              ],
            },
          ]),
        )
      : undefined;
    let pid: number | undefined;
    client = query({
      prompt: inputs(),
      options: {
        cwd: peer.cwd,
        env: modelEnvironment(peer),
        title: peer.title,
        model: RECRUITING_CLAUDE_MODEL,
        ...(effort ? { effort } : {}),
        ...(hasTranscript ? { resume: peer.nativeSessionId } : { sessionId: peer.nativeSessionId }),

        persistSession: true,
        sessionStore: claudeTranscript(
          db,
          lease,
          peer.nativeSessionId,
          resumeInput && deferred?.interleaved ? deferred.cursor : undefined,
        ),
        sessionStoreFlush: "eager",
        settingSources: ["user"],
        skills: "all",
        plugins: [{ type: "local", path: skillsDir }],
        extraArgs: { "replay-user-messages": null },
        tools: [
          "Skill",
          "ToolSearch",
          ...(roleAgent ? ["Agent"] : []),
          ...(peer.recruiting ? ["ListAgents", "SendMessage"] : []),
        ],
        agents: specialists,
        allowedTools: [
          "Skill",
          "ToolSearch",
          ...(peer.recruiting ? ["ListAgents", "SendMessage"] : []),
          ...(roleAgent ? ["Agent"] : []),
        ],
        mcpServers: { recruiting: toolEndpoint.config },
        canUseTool: async (name, args, request) => {
          await admittingPeer;
          return (
            (run &&
              (await tools.resumePermission(
                name,
                args,
                request.toolUseID,
                endpoint.nativeSessionId,
                request.signal,
              ))) || {
              behavior: "deny",
              message: "This capability is outside the assigned recruiting tools.",
            }
          );
        },
        maxBudgetUsd: RUN_COST_LIMIT_USD,
        abortController: controller,
        systemPrompt: [
          config.systemPrompt,
          "Use the recruiting MCP tools for business operations, questions and confirmations. The recruiter can steer a pending draft in the conversation. Their latest instruction updates the same request. When the permission result carries their words, change the actual candidate-facing draft, remove the superseded asks and show the revised draft for approval. If they supply the complete replacement email, use their wording, including line breaks and signature. An outside send requires the recruiter's own decision on its exact draft. Use your assigned Skill tools when relevant. Use native SendMessage to communicate with a separate long-lived role or the supervisor. Use new_role for a new role, then pass the original saved request to its returned address with ListAgents and SendMessage. If the new conversation is still starting, call open_recruiting_chat on that same address and continue the handoff yourself. To contact an existing peer, first use open_recruiting_chat with its exact address from the directory below, then native ListAgents and SendMessage. Use ToolSearch to find SendMessage when it is deferred. For a status check, read_send_receipts gives Kruit the human decisions and provider outcomes directly. If a fact is missing, ask the role only for that fact. A discarded card ends the earlier request, including any copy still in transit. Report a future draft only when a later recruiter instruction and an actual active request support it. A role answering a status check reads the original decision and the actual send receipt, reports both to Kruit and creates no new draft. A role returns the actual result to Kruit once. On receiving the result Kruit tells the recruiter and ends its turn. Current peers:",
          JSON.stringify(addresses),
        ].join("\n"),
        spawnClaudeCodeProcess({ command, args, cwd, env, signal }) {
          const childEnv: Record<string, string | undefined> = modelEnvironment(endpoint);
          // The transport adds its own entrypoint/stream flags. Never inherit credentials from API/worker.
          for (const name of [
            "CLAUDE_CONFIG_DIR", // SDK-owned, hydrated native transcript and settings on resume.
            "CLAUDE_CODE_ENTRYPOINT",
            "CLAUDE_AGENT_SDK_VERSION",
            "CLAUDE_CODE_SDK_CLIENT",
            "CLAUDE_CODE_ENABLE_SDK_FILE_CHECKPOINTING",
          ]) {
            if (env[name]) childEnv[name] = env[name];
          }
          // Native SessionStore restores into a private configuration per process. Its account-level
          // peer discovery reads config/sessions; all this account's peers need that one registry.
          if (childEnv.CLAUDE_CONFIG_DIR && childEnv.CLAUDE_CONFIG_DIR !== endpoint.configDir) {
            const registry = join(endpoint.configDir, "sessions");
            mkdirSync(registry, { recursive: true, mode: 0o700 });
            symlinkSync(registry, join(childEnv.CLAUDE_CONFIG_DIR, "sessions"), "dir");
          }
          const child = spawn(command, args, {
            cwd,
            env: childEnv,
            signal,
            stdio: ["pipe", "pipe", "pipe"],
          });
          child.stderr.resume();
          pid = child.pid;
          return child;
        },
        hooks: {
          PreToolUse: [
            {
              matcher: "mcp__recruiting__.*",
              hooks: [
                async (...args) => {
                  const [event] = args;
                  if (
                    parked &&
                    event.hook_event_name === "PreToolUse" &&
                    event.tool_use_id === deferred?.id
                  ) {
                    return {
                      hookSpecificOutput: {
                        hookEventName: "PreToolUse",
                        permissionDecision: "defer",
                      },
                    };
                  }
                  try {
                    return await tools.before(...args);
                  } catch (error) {
                    const message = redactSecrets(
                      error instanceof Error ? error.message : "Recruiting tool failed",
                      secrets,
                    );
                    getLogger().warn("recruiting.sdk.tool_failed", {
                      name: event.hook_event_name === "PreToolUse" ? event.tool_name : undefined,
                      error: message,
                    });
                    return {
                      hookSpecificOutput: {
                        hookEventName: "PreToolUse",
                        permissionDecision: "deny",
                        permissionDecisionReason: message,
                      },
                    };
                  }
                },
              ],
            },
            {
              matcher: "SendMessage",
              hooks: [
                async (event) => {
                  if (event.hook_event_name !== "PreToolUse") return {};
                  if (event.agent_id || event.session_id !== endpoint.nativeSessionId)
                    return {
                      hookSpecificOutput: {
                        hookEventName: "PreToolUse",
                        permissionDecision: "deny",
                        permissionDecisionReason:
                          "Only this recruiting session can address a peer.",
                      },
                    };
                  const raw = event.tool_input as {
                    to?: string;
                    message?: string;
                  };
                  const ok =
                    typeof raw.to === "string" &&
                    typeof raw.message === "string" &&
                    (await endpoint.prepareSend(raw.to, allSignals));
                  const text = ok
                    ? await endpoint.sourceFor(raw.to!, raw.message!, run?.source)
                    : raw.message;
                  return {
                    hookSpecificOutput: {
                      hookEventName: "PreToolUse",
                      permissionDecision: ok ? "allow" : "deny",
                      ...(ok
                        ? { updatedInput: { ...raw, message: text } }
                        : {
                            permissionDecisionReason:
                              "This recipient is unavailable or outside your assigned conversations.",
                          }),
                    },
                  };
                },
              ],
            },
          ],
        },
      },
    });
    const consume = (async () => {
      for await (const m of client!) {
        lastActivity = Date.now();
        if (m.type === "system" && m.subtype === "init") {
          getLogger().info("recruiting.sdk.ready", {
            sessionId: key.sessionId,
            servers: m.mcp_servers,
            toolCount: m.tools.length,
          });
        }
        if (m.type === "system" && ["mirror_error", "session_writes_lost"].includes(m.subtype))
          throw new Error("The recruiting session transcript could not be persisted.");
        if (m.type === "user" && m.origin?.kind === "peer" && !m.parent_tool_use_id && m.uuid) {
          const origin = m.origin;
          const deliveryId = m.uuid;
          admittingPeer = (async () => {
            const sender = await endpoint.verifiedOrigin(origin.verifiedPeerPid);
            if (!sender)
              throw new Error("The incoming agent message did not originate from this account.");
            const source = await endpoint.receivedRecruiterSource(sender, origin.body);
            await recordInterleavedTurn();
            if (!run) {
              await start({ id: parked && deferred?.runId ? deferred.runId : deliveryId, source });
            } else if (source) {
              await deps.runner.operations?.steered(run.id, source.messageId);
            }
          })();
          await admittingPeer;
          admittingPeer = undefined;
        }
        if (m.type === "assistant" && !m.parent_tool_use_id && !m.error && run) {
          if (resumeInput?.kind === "message" && humanDecisionSent && !humanDecisionConsumed) {
            humanDecisionConsumed =
              m.user_message_uuid === resumeInput.id ||
              Boolean(m.user_message_uuids?.includes(resumeInput.id));
            if (!humanDecisionConsumed) continue;
          }
          const text = m.message.content
            .flatMap((b) => (b.type === "text" ? [b.text] : []))
            .join("");
          if (text.trim()) await projection.postText(run.id, text, m.uuid);
        }
        if (m.type !== "result") continue;
        if (!run) continue;
        const id = run.id;
        const error =
          m.subtype === "success"
            ? m.is_error
              ? new Error(m.result)
              : undefined
            : new Error([m.subtype, ...m.errors].join(" "));
        for (const [model, usage] of Object.entries(m.modelUsage ?? {})) {
          const last = priorUsage[model];
          // A resumed query restores cumulative counters; a reset starts a fresh accounting period.
          const previous = last && last.costUSD <= usage.costUSD ? last : undefined;
          await recordRunUsage(
            { prisma: db, events: deps.projection.events },
            { ...key, runId: id },
            {
              type: "usage",
              provider: "anthropic",
              model,
              callId: `${m.uuid}:${model}`,
              inputTokens: Math.max(0, usage.inputTokens - (previous?.inputTokens ?? 0)),
              outputTokens: Math.max(0, usage.outputTokens - (previous?.outputTokens ?? 0)),
              cacheReadTokens: Math.max(
                0,
                usage.cacheReadInputTokens - (previous?.cacheReadInputTokens ?? 0),
              ),
              cacheWriteTokens: Math.max(
                0,
                usage.cacheCreationInputTokens - (previous?.cacheCreationInputTokens ?? 0),
              ),
              costUsd: Math.max(0, usage.costUSD - (previous?.costUSD ?? 0)),
              costSource: "provider",
              usageSource: "provider",
            },
          );
          priorUsage[model] = usage;
        }
        if (Object.keys(m.modelUsage ?? {}).length) await setValue("usage", priorUsage);
        const held = m.subtype === "success" ? m.deferred_tool_use : undefined;
        getLogger().info("recruiting.sdk.result", {
          id,
          terminal: m.subtype === "success" ? m.terminal_reason : m.subtype,
          toolId: held?.id,
        });
        if (held) {
          const cards = await db.message.findMany({
            where: { threadId: key.threadId, runId: id, role: "bot" },
            select: { blocks: true },
          });
          const card = cards
            .flatMap((row) => (Array.isArray(row.blocks) ? row.blocks : []))
            .find(
              (b) =>
                b &&
                typeof b === "object" &&
                !Array.isArray(b) &&
                b.kind === "ask" &&
                b.toolCallId === held.id,
            ) as { approvalEffectId?: string } | undefined;
          if (!card)
            throw new Error("The SDK deferred an action without its original product card.");
          const checkpoint = await db.sessionEntry.findFirst({
            where: {
              sessionId: key.sessionId,
              type: "claude",
              customType: "",
              body: { path: ["attachment", "toolUseID"], equals: held.id },
            },
            orderBy: { seq: "desc" },
            select: { body: true },
          });
          const cursor = (checkpoint?.body as { uuid?: string } | undefined)?.uuid;
          await setValue("deferred", {
            id: held.id,
            effectId: card.approvalEffectId,
            runId: id,
            cursor,
          });
        }
        const consumed = m.user_message_uuids ?? (m.user_message_uuid ? [m.user_message_uuid] : []);
        // A native replay can finish before the following keyboard message runs. Both belong
        // to the same human decision; keep its product run open until the SDK consumes it.
        if (
          !held &&
          !error &&
          resumeInput?.kind === "message" &&
          humanDecisionSent &&
          !consumed.includes(resumeInput.id)
        )
          continue;
        if (!held && deferred && resumeInput) await setValue("deferred", null);
        const acknowledgements = consumed.flatMap((uuid) =>
          submitted.has(uuid) ? [submitted.get(uuid)!] : [],
        );
        if (resumeInput) acknowledgements.push(resumeInput);
        // Older error/deferral frames omit the UUID. Match only an unambiguous active original.
        if (!acknowledgements.length && (held || error) && run.input && submitted.has(run.input.id))
          acknowledgements.push(run.input);
        await finish(error);
        for (const i of acknowledgements) await mark(i, id);
        resumeInput = undefined;
        if (held || error) {
          close();
          break;
        }
        const next = submitted.values().next().value;
        if (next) await start({ id: next.id, input: next, source: await source(next) });
        pump();
      }
    })();
    void consume.catch((error) => {
      if (!closing && !allSignals.aborted) fail(error);
    });
    await client.initializationResult();
    if (!pid) throw new Error("Claude did not start its recruiting process.");
    await peer.started(pid);
    unsub = await deps.realtime.subscribe(sessionTopic(key.sessionId), AsyncResource.bind(pump));
    scheduleTimer = setInterval(pump, 1000);
    pump();
    await consume;
    if (fatal) throw fatal;
    return outcome;
  } catch (error) {
    if ((!allSignals.aborted && !closing) || fatal) {
      const failure = fatal ?? (error instanceof Error ? error : new Error(String(error)));
      if (!run) {
        const first = (await pendingSessionInputs(db, key.sessionId))[0] as unknown as
          | Input
          | undefined;
        if (first) await start({ id: first.id, input: first }, false);
      }
      await finish(failure);
      throw failure;
    }
    return outcome;
  } finally {
    clearTimeout(turnTimeout);
    clearInterval(scheduleTimer);
    clearInterval(heartbeat);
    unsub?.();
    close();
    await pumping;
    allSignals.removeEventListener("abort", onAbort);
    if (skillsDir) await rm(skillsDir, { recursive: true, force: true });
    await toolEndpoint?.close();
    await peer?.closed();
    await releaseSessionLease(db, lease);
  }
}
