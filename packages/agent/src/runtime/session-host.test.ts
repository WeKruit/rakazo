import { AsyncLocalStorage } from "node:async_hooks";
import type {
  AgentLane,
  AgentMessage,
  AgentTool,
  HarnessEvent,
  Session,
  SessionMetadata,
} from "@earendil-works/pi-agent-core";
import { BACKGROUND_CONTEXT, MemorySessionRepo } from "@earendil-works/pi-agent-core";
import type {
  FauxProviderHandle,
  FauxResponseStep,
  Model,
  MutableModels,
  Provider,
  TranscriptContext,
} from "@earendil-works/pi-ai";
import {
  createModels,
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
  Type,
} from "@earendil-works/pi-ai";
import { AssistantMessageEventStream } from "@earendil-works/pi-ai/utils/event-stream";
import type { AgentRunRequest } from "@rakazo/adapter-kit";
import { getLogger } from "@rakazo/logging";
import { afterEach, describe, expect, it, vi } from "vitest";

const catalog = vi.hoisted(() => ({ models: undefined as unknown }));

// Account models resolve each configured model through the shared runtime catalog.
vi.mock("@earendil-works/pi-ai/providers/all", () => ({
  builtinModels: () => catalog.models,
}));
vi.mock("../../../adapters/src/pi-current-models.js", () => ({ supplementPiModels: (models: unknown) => models }));

import type { AccountModelRequest, AccountModels } from "./harness-models.js";
import { createAccountModels } from "./harness-models.js";
import { ROLE_CONTEXT_KEY } from "../input/role-context.js";
import type { SessionConfig } from "./session-config.js";
import { buildSessionConfig, piToolScope } from "./session-config.js";
import { driveAsSessionAccount, NO_LONGER_AVAILABLE, runApprovedCall } from "./session-driver.js";
import type {
  SessionHostDeps,
  SessionHostOutcome,
  SessionInputKind,
  SessionInputRow,
  SessionLeaseKeeper,
} from "./session-host.js";
import { inputMessage, runSessionHost, STOPPED_FACT } from "./session-host.js";
import { withForcedSkill } from "./session-load.js";
import { createToolGate } from "./tool-gate.js";
import type { SendToolDefinition, ToolScope, ToolServices } from "../../tools/_kit/contract.js";
import { buildToolSet } from "./pi-tool-set.js";

const INTERRUPTED = "Tool execution was interrupted.";

function memoryInputs() {
  const rows: SessionInputRow[] = [];
  const delivered = new Map<string, { piEntryId?: string; operationId?: string }>();
  let seq = 0;
  let markWorks = true;
  return {
    rows,
    delivered,
    submit(
      kind: SessionInputKind,
      text = "",
      trigger = "person",
      payload: Record<string, unknown> = {},
    ): SessionInputRow {
      seq += 1;
      const row: SessionInputRow = {
        id: `input-${seq}`,
        seq,
        kind,
        messageId: kind === "stop" ? null : `message-${seq}`,
        payload: { ...payload, text },
        trigger,
      };
      rows.push(row);
      return row;
    },
    /** Simulates a worker that dies between the Pi commit and the delivery mark. */
    loseMarks() {
      markWorks = false;
    },
    source: {
      async pending() {
        return rows.filter((row) => !delivered.has(row.id));
      },
      async markDelivered(inputId: string, delivery: { piEntryId?: string; operationId?: string }) {
        if (markWorks) delivered.set(inputId, delivery);
      },
    },
  };
}

function memorySessions() {
  const repo = new MemorySessionRepo();
  let metadata: SessionMetadata | undefined;
  return async (): Promise<Session> => {
    if (metadata) return repo.open(metadata, BACKGROUND_CONTEXT);
    const session = await repo.create({ id: "session-1" }, BACKGROUND_CONTEXT);
    metadata = session.metadata;
    return session;
  };
}

function fauxModels(provider = "faux") {
  const faux = fauxProvider({ provider, models: [{ id: "model" }] });
  const models = createModels();
  models.setProvider(faux.provider);
  return { faux, models, model: faux.getModel() };
}

function tool(
  name: string,
  execute: (toolCallId: string, signal?: AbortSignal) => Promise<string>,
): AgentTool & { calls: string[] } {
  const calls: string[] = [];
  return {
    name,
    label: name,
    description: `Test tool ${name}.`,
    parameters: Type.Object({}),
    calls,
    async execute(toolCallId, _params, signal) {
      calls.push(toolCallId);
      const text = await execute(toolCallId, signal);
      return { content: [{ type: "text", text }], details: undefined };
    },
  };
}

/** A send tool that shows its card, as requestApproval leaves the paused call. */
function sendCard(effectId: string): AgentTool {
  return {
    name: "send",
    label: "send",
    description: "Test send.",
    parameters: Type.Object({}),
    async execute() {
      return {
        content: [{ type: "text", text: JSON.stringify({ waiting: "approval", card: effectId }) }],
        details: { approval: "paused", effectId },
        terminate: true,
      };
    },
  };
}

/** The words of each user message the model read (its first text part; the second is the time). */
function userTexts(context: TranscriptContext): string[] {
  return context.messages.flatMap((message) =>
    message.role !== "user"
      ? []
      : typeof message.content === "string"
        ? [message.content]
        : message.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).slice(0, 1),
  );
}

/** Each tool result the model read: its call id and text. */
function toolResults(context: TranscriptContext): { id: string; text: string }[] {
  return context.messages.flatMap((message) =>
    message.role !== "toolResult"
      ? []
      : [
          {
            id: message.toolCallId,
            text: message.content
              .flatMap((part) => (part.type === "text" ? [part.text] : []))
              .join(""),
          },
        ],
  );
}

function never<T>(): Promise<T> {
  return new Promise<T>(() => undefined);
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

interface HostHandle {
  events: HarnessEvent[];
  lane: () => AgentLane;
  notify: () => void;
  alive: { value: boolean };
  released: { value: boolean };
  renewals: { value: number };
  stop: () => Promise<SessionHostOutcome>;
  done: Promise<SessionHostOutcome>;
}

function startHost(options: {
  openSession: () => Promise<Session>;
  inputs: ReturnType<typeof memoryInputs>;
  config: () => SessionConfig;
  onEvent?: (event: HarnessEvent, lane: AgentLane) => void;
  endStaleRun?: (runId: string) => Promise<void>;
  runApproved?: SessionHostDeps["runApproved"];
  offerConfirmation?: SessionHostDeps["offerConfirmation"];
  answeredInChat?: SessionHostDeps["answeredInChat"];
  routineCheck?: SessionHostDeps["routineCheck"];
  catchUp?: SessionHostDeps["catchUp"];
  abortRun?: SessionHostDeps["abortRun"];
  resumeRun?: SessionHostDeps["resumeRun"];
  /** How the lease before this owner's ended. */
  previous?: SessionLeaseKeeper["previous"];
  idleEvictMs?: number;
}): HostHandle {
  const events: HarnessEvent[] = [];
  const listeners = new Set<() => void>();
  const alive = { value: true };
  const released = { value: false };
  const renewals = { value: 0 };
  let lane: AgentLane | undefined;
  const controller = new AbortController();
  const deps: SessionHostDeps = {
    acquireLease: async () => ({
      previous: options.previous ?? "handed_back",
      renew: async () => {
        renewals.value += 1;
        return alive.value;
      },
      release: async () => {
        released.value = true;
      },
    }),
    inputs: options.inputs.source,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    openSession: options.openSession,
    buildConfig: async () => options.config(),
    reloadConfig: async () => options.config(),
    onEvent(event, context) {
      lane = context.lane;
      events.push(event);
      options.onEvent?.(event, context.lane);
    },
    ...(options.endStaleRun ? { endStaleRun: options.endStaleRun } : {}),
    ...(options.runApproved ? { runApproved: options.runApproved } : {}),
    ...(options.offerConfirmation ? { offerConfirmation: options.offerConfirmation } : {}),
    ...(options.answeredInChat ? { answeredInChat: options.answeredInChat } : {}),
    ...(options.routineCheck ? { routineCheck: options.routineCheck } : {}),
    ...(options.catchUp ? { catchUp: options.catchUp } : {}),
    ...(options.abortRun ? { abortRun: options.abortRun } : {}),
    ...(options.resumeRun ? { resumeRun: options.resumeRun } : {}),
    timing: {
      renewMs: 5,
      quiesceMs: 2_000,
      ...(options.idleEvictMs === undefined ? {} : { idleEvictMs: options.idleEvictMs }),
    },
  };
  const done = runSessionHost(deps, controller.signal);
  return {
    events,
    lane: () => lane!,
    notify: () => {
      for (const listener of listeners) listener();
    },
    alive,
    released,
    renewals,
    done,
    stop: () => {
      controller.abort();
      return done;
    },
  };
}

function ofType<T extends HarnessEvent["type"]>(events: HarnessEvent[], type: T) {
  return events.filter((event): event is Extract<HarnessEvent, { type: T }> => event.type === type);
}

function simpleConfig(
  models: MutableModels,
  model: Model<string>,
  tools: AgentTool[] = [],
  guardrails?: Parameters<typeof buildSessionConfig>[0]["guardrails"],
): () => SessionConfig {
  return () =>
    buildSessionConfig({
      models,
      model,
      systemPrompt: "Test agent.",
      tools,
      ...(guardrails ? { guardrails } : {}),
    });
}

async function settle(faux: FauxProviderHandle, steps: FauxResponseStep[]) {
  faux.setResponses(steps);
}

const hosts: HostHandle[] = [];
afterEach(async () => {
  await Promise.allSettled(hosts.splice(0).map((host) => host.stop()));
});
function track(host: HostHandle): HostHandle {
  hosts.push(host);
  return host;
}

describe("session host", () => {
  // Branch play 11-29, candidate-conversation: without the date, "Tuesday" became 11-30 (a Monday).
  // Gate 5e7c736: the date written beside a lone "？" was read as the person's question; the date
  // is a run fact now (run-facts.test.ts).
  it("gives the model only the person's words as their message", () => {
    const message = inputMessage({
      id: "i",
      seq: 1,
      kind: "message",
      payload: { text: "Tuesday 2:30" },
      trigger: "user",
    });
    expect(message.content).toEqual([{ type: "text", text: "Tuesday 2:30" }]);
  });

  it("keeps each Pi prompt skill pick separate from namesakes, stale picks and typed commands", async () => {
    const { faux, models, model } = fauxModels();
    const read: string[][] = [];
    await settle(faux, [(context: TranscriptContext) => {
      read.push(userTexts(context));
      return fauxAssistantMessage("ok");
    }]);
    const personal = {
      id: "mine", revision: 2, name: "Daily", source: "user" as const,
      description: "Review", content: "Private steps", readOnly: false,
    };
    const product = {
      ...personal, id: "builtin:Daily", revision: 1, source: "builtin" as const,
      content: "Product steps", readOnly: true,
    };
    const inputs = memoryInputs();
    const prior = (id: string, skillSelection?: { id: string; revision: number }) =>
      inputMessage({ id, seq: 1, kind: "message", trigger: "user", payload: { text: "/Daily", skillSelection } });
    const host = track(startHost({
      openSession: memorySessions(),
      inputs,
      config: () => buildSessionConfig({
        models, model, tools: [], systemPrompt: "Test agent.",
        runFacts: withForcedSkill(async () => [personal, product], async () => undefined),
      }),
      catchUp: async () => ({
        messages: [
          inputMessage({ id: "routine", seq: 1, kind: "message", trigger: "routine", payload: { text: "@Daily" } }),
          prior("typed"),
          prior("stale", { id: personal.id, revision: 1 }),
          prior("picked", { id: personal.id, revision: 2 }),
        ],
        seen: async () => {},
      }),
    }));
    inputs.submit("message", "/Daily", "user", { skillSelection: { id: product.id, revision: 1 } });
    host.notify();
    await vi.waitFor(() => expect(read).toHaveLength(1));
    expect(read[0]).toEqual([
      "@Daily", "/Daily", "/Daily", "/Daily", "/Daily",
      expect.stringContaining(personal.content),
      expect.stringContaining(personal.content), personal.content, product.content,
    ]);
  });

  it("places each run's facts after its prompt, where the model reads them", async () => {
    const { faux, models, model } = fauxModels();
    const read: string[][] = [];
    await settle(faux, [
      (context: TranscriptContext) => {
        read.push(userTexts(context));
        return fauxAssistantMessage("ok");
      },
    ]);
    const prompts: string[][] = [];
    const inputs = memoryInputs();
    const host = track(
      startHost({
        openSession: memorySessions(),
        inputs,
        config: () =>
          buildSessionConfig({
            models,
            model,
            systemPrompt: "Test agent.",
            tools: [],
            runFacts: async (prompt) => {
              prompts.push(
                prompt.map((message) =>
                  String((message as { rakazoInputId?: unknown }).rakazoInputId),
                ),
              );
              return {
                role: "user",
                content: [{ type: "text", text: "<run_facts>facts</run_facts>" }],
                timestamp: 0,
              };
            },
          }),
      }),
    );
    const input = inputs.submit("message", "find ten");
    host.notify();
    await vi.waitFor(() => expect(read).toHaveLength(1));
    expect(prompts).toEqual([[input.id]]);
    expect(read[0]).toEqual(["find ten", "<run_facts>facts</run_facts>"]);
  });
  it("adds a context message once per session, not on every run", async () => {
    const { faux, models, model } = fauxModels();
    const read: string[][] = [];
    const answer = (context: TranscriptContext) => {
      read.push(userTexts(context));
      return fauxAssistantMessage("ok");
    };
    await settle(faux, [answer, answer]);
    const inputs = memoryInputs();
    const host = track(
      startHost({
        openSession: memorySessions(),
        inputs,
        config: () =>
          buildSessionConfig({
            models,
            model,
            systemPrompt: "Test agent.",
            tools: [],
            runFacts: async (_prompt, _signal, seen) =>
              (await seen("role-1:revision-1"))
                ? undefined
                : ({
                    role: "user",
                    content: [{ type: "text", text: "<role>one</role>" }],
                    timestamp: 0,
                    [ROLE_CONTEXT_KEY]: "role-1:revision-1",
                  } as AgentMessage),
          }),
      }),
    );
    inputs.submit("message", "find ten");
    host.notify();
    await vi.waitFor(() => expect(read).toHaveLength(1));
    inputs.submit("message", "find more");
    host.notify();
    await vi.waitFor(() => expect(read).toHaveLength(2));
    expect(read[0]).toEqual(["find ten", "<role>one</role>"]);
    expect(read[1]).toEqual(["find ten", "<role>one</role>", "find more"]);
  });
  it("starts each run on the agent's configuration as it is now", async () => {
    const { faux, models, model } = fauxModels();
    const prompts: string[] = [];
    const answer = (context: TranscriptContext) => {
      prompts.push(
        JSON.stringify(context.messages.filter((message) => (message.role as string) === "system")),
      );
      return fauxAssistantMessage("ok");
    };
    await settle(faux, [answer, answer]);
    const inputs = memoryInputs();
    let version = 0;
    const host = track(
      startHost({
        openSession: memorySessions(),
        inputs,
        config: () => {
          version += 1;
          return buildSessionConfig({
            models,
            model,
            systemPrompt: `Instructions v${version}.`,
            tools: [],
          });
        },
      }),
    );
    inputs.submit("message", "first");
    host.notify();
    await vi.waitFor(() => expect(prompts).toHaveLength(1));
    inputs.submit("message", "second");
    host.notify();
    await vi.waitFor(() => expect(prompts).toHaveLength(2));
    expect(prompts[0]).toContain("Instructions v1.");
    expect(prompts[1]).toContain("Instructions v2.");
    expect(prompts[1]).not.toContain("Instructions v1.");
  });
  // Gate 5e7c736 (11-30): a message notified to a live session ran its tools outside the
  // account's database identity ("Protected database access requires an actor"); a fresh drive
  // worked, so only the second message within the idle window failed.
  it("runs a notified input's tools in the context the session was driven in", async () => {
    const { faux, models, model } = fauxModels();
    await settle(faux, [
      fauxAssistantMessage(fauxToolCall("artifact_read", {})),
      fauxAssistantMessage("first done"),
      fauxAssistantMessage(fauxToolCall("artifact_read", {})),
      fauxAssistantMessage("second done"),
    ]);
    const account = new AsyncLocalStorage<string>();
    const seen: Array<string | undefined> = [];
    const read = tool("artifact_read", async () => {
      seen.push(account.getStore());
      return "ok";
    });
    const inputs = memoryInputs();
    inputs.submit("message", "first");
    const host = track(
      account.run("account-1", () =>
        startHost({
          openSession: memorySessions(),
          inputs,
          config: simpleConfig(models, model, [read]),
        }),
      ),
    );
    await vi.waitFor(() => expect(ofType(host.events, "run_end")).toHaveLength(1));
    inputs.submit("message", "second");
    // The realtime listener calls back from its own context (here the test's), outside the drive.
    setImmediate(() => host.notify());
    await vi.waitFor(() => expect(seen).toHaveLength(2));
    expect(seen).toEqual(["account-1", "account-1"]);
  });
  it("releases an idle session once its run has ended", async () => {
    const { faux, models, model } = fauxModels();
    await settle(faux, [fauxAssistantMessage("hi")]);
    const inputs = memoryInputs();
    const host = track(
      startHost({
        openSession: memorySessions(),
        inputs,
        config: simpleConfig(models, model),
        idleEvictMs: 50,
      }),
    );
    inputs.submit("message", "hello");
    host.notify();
    expect(await host.done).toBe("released");
    expect(host.released.value).toBe(true);
    expect(ofType(host.events, "run_end")).toHaveLength(1);
  });
  it("keeps renewing its lease while a delivery pass is stuck", async () => {
    const { faux, models, model } = fauxModels();
    await settle(faux, [fauxAssistantMessage(fauxToolCall("artifact_read", {}))]);
    const read = tool("artifact_read", () => never());
    const inputs = memoryInputs();
    const host = track(
      startHost({
        openSession: memorySessions(),
        inputs,
        config: simpleConfig(models, model, [read]),
      }),
    );
    inputs.submit("message", "what do you remember");
    host.notify();
    await vi.waitFor(() => expect(read.calls).toHaveLength(1));
    // A delivery pass that does not return (here: the outbox read hangs) must not stop the
    // heartbeat, or the lease lapses mid-run and another owner takes the session.
    inputs.source.pending = () => never();
    host.notify();
    const before = host.renewals.value;
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(host.renewals.value - before).toBeGreaterThan(5);
  });

  it("message while idle starts one run", async () => {
    const { faux, models, model } = fauxModels();
    await settle(faux, [fauxAssistantMessage("hello back")]);
    const inputs = memoryInputs();
    const host = track(
      startHost({ openSession: memorySessions(), inputs, config: simpleConfig(models, model) }),
    );
    const input = inputs.submit("message", "hello");
    host.notify();

    await vi.waitFor(() => expect(ofType(host.events, "run_end")).toHaveLength(1));
    const [start] = ofType(host.events, "run_start");
    expect(ofType(host.events, "run_start")).toHaveLength(1);
    expect(inputs.delivered.get(input.id)?.operationId).toBe(start?.runId);
    expect(ofType(host.events, "run_end")[0]?.status).toBe("completed");
  });

  it("message while running is steered into the same run", async () => {
    const { faux, models, model } = fauxModels();
    const gate = deferred();
    const seen: TranscriptContext[] = [];
    await settle(faux, [
      async () => {
        await gate.promise;
        return fauxAssistantMessage("first answer");
      },
      (context) => {
        seen.push(context);
        return fauxAssistantMessage("second answer");
      },
    ]);
    const inputs = memoryInputs();
    const host = track(
      startHost({ openSession: memorySessions(), inputs, config: simpleConfig(models, model) }),
    );
    inputs.submit("message", "find five engineers");
    host.notify();
    await vi.waitFor(() => expect(faux.state.callCount).toBe(1));
    const steer = inputs.submit("message", "only in Berlin");
    host.notify();
    await vi.waitFor(() => expect(inputs.delivered.has(steer.id)).toBe(true));
    gate.resolve();

    await vi.waitFor(() => expect(ofType(host.events, "run_end")).toHaveLength(1));
    expect(ofType(host.events, "run_start")).toHaveLength(1);
    expect(userTexts(seen[0]!)).toEqual(["find five engineers", "only in Berlin"]);
  });

  // Workloop room catch-up (PRD §2.10): what the session has not seen goes in first, as context,
  // whether the message starts a run or is steered into one, and is seen only once delivered.
  it("the messages a session has not seen go before the input that starts or steers a run", async () => {
    const { faux, models, model } = fauxModels();
    const gate = deferred();
    const seen: TranscriptContext[] = [];
    await settle(faux, [
      async (context) => {
        seen.push(context);
        await gate.promise;
        return fauxAssistantMessage("first answer");
      },
      (context) => {
        seen.push(context);
        return fauxAssistantMessage("second answer");
      },
    ]);
    const inputs = memoryInputs();
    const marked: string[] = [];
    const skipped: string[][] = [];
    const host = track(
      startHost({
        openSession: memorySessions(),
        inputs,
        config: simpleConfig(models, model),
        async catchUp(input, skip) {
          skipped.push([...skip]);
          return {
            messages: [
              {
                role: "user",
                content: [{ type: "text", text: `unseen before ${input.messageId}` }],
                timestamp: Date.now(),
              },
            ],
            seen: async () => {
              marked.push(input.messageId!);
            },
          };
        },
      }),
    );
    inputs.submit("message", "find five engineers");
    host.notify();
    await vi.waitFor(() => expect(faux.state.callCount).toBe(1));
    expect(marked).toEqual(["message-1"]);
    const steer = inputs.submit("message", "only in Berlin");
    host.notify();
    await vi.waitFor(() => expect(inputs.delivered.has(steer.id)).toBe(true));
    gate.resolve();

    await vi.waitFor(() => expect(ofType(host.events, "run_end")).toHaveLength(1));
    expect(userTexts(seen[1]!)).toEqual([
      "unseen before message-1",
      "find five engineers",
      "unseen before message-2",
      "only in Berlin",
    ]);
    expect(marked).toEqual(["message-1", "message-2"]);
    expect(skipped[0]).toEqual(["message-1"]);
  });

  it("a routine whose check printed nothing starts no run; its output is the run's data", async () => {
    const { faux, models, model } = fauxModels();
    const seen: TranscriptContext[] = [];
    await settle(faux, [
      (context) => {
        seen.push(context);
        return fauxAssistantMessage("two new replies");
      },
    ]);
    const inputs = memoryInputs();
    const checked: string[] = [];
    const host = track(
      startHost({
        openSession: memorySessions(),
        inputs,
        config: simpleConfig(models, model),
        async routineCheck(operationId, input) {
          checked.push(operationId);
          return (input.payload as { routineId?: string }).routineId === "quiet"
            ? { quiet: true }
            : { note: "<probe_output>2 replies</probe_output>" };
        },
      }),
    );
    const quiet = inputs.submit("message", "check the inbox", "routine", { routineId: "quiet" });
    host.notify();
    await vi.waitFor(() => expect(inputs.delivered.has(quiet.id)).toBe(true));
    expect(ofType(host.events, "run_start")).toHaveLength(0);
    inputs.submit("message", "check the inbox", "routine", { routineId: "busy" });
    host.notify();
    await vi.waitFor(() => expect(ofType(host.events, "run_end")).toHaveLength(1));
    expect(ofType(host.events, "run_start")[0]!.runId).toBe(checked[1]);
    expect(JSON.stringify(seen[0]!.messages)).toContain("<probe_output>2 replies</probe_output>");
    // A person's message is never checked.
    inputs.submit("message", "hello");
    host.notify();
    await vi.waitFor(() => expect(ofType(host.events, "run_end")).toHaveLength(2));
    expect(checked).toHaveLength(2);
  });

  it("late steer after run_end starts the next run", async () => {
    const { faux, models, model } = fauxModels();
    const seen: TranscriptContext[] = [];
    await settle(faux, [
      fauxAssistantMessage("first answer"),
      (context) => {
        seen.push(context);
        return fauxAssistantMessage("late answer");
      },
    ]);
    const inputs = memoryInputs();
    let steered = false;
    const host = track(
      startHost({
        openSession: memorySessions(),
        inputs,
        config: simpleConfig(models, model),
        onEvent: (event, lane) => {
          // The host's own steer committing just after the final boundary: Pi keeps it in the inbox.
          if (event.type === "run_end" && !steered) {
            steered = true;
            const late: SessionInputRow = {
              id: "late-input",
              seq: 99,
              kind: "message",
              payload: { text: "one more thing" },
              trigger: "person",
            };
            void lane.steer(inputMessage(late), undefined, BACKGROUND_CONTEXT);
          }
        },
      }),
    );
    inputs.submit("message", "hello");
    host.notify();

    await vi.waitFor(() => expect(ofType(host.events, "run_end")).toHaveLength(2));
    const order = host.events
      .filter((event) => event.type === "run_start" || event.type === "run_end")
      .map((event) => event.type);
    expect(order).toEqual(["run_start", "run_end", "run_start", "run_end"]);
    expect(faux.state.callCount).toBe(2);
    expect(userTexts(seen[0]!).filter((text) => text === "one more thing")).toHaveLength(1);
  });

  it("stop aborts the running operation and the message it kept starts the next run", async () => {
    const { faux, models, model } = fauxModels();
    const seen: TranscriptContext[] = [];
    await settle(faux, [
      async (_context, options) => {
        await new Promise((resolve) => options?.signal?.addEventListener("abort", resolve));
        return fauxAssistantMessage("never seen");
      },
      (context) => {
        seen.push(context);
        return fauxAssistantMessage("after stop");
      },
    ]);
    const inputs = memoryInputs();
    const host = track(
      startHost({ openSession: memorySessions(), inputs, config: simpleConfig(models, model) }),
    );
    inputs.submit("message", "long search");
    host.notify();
    await vi.waitFor(() => expect(faux.state.callCount).toBe(1));
    inputs.submit("message", "also check Munich");
    inputs.submit("stop");
    host.notify();

    // The message the stop pulled out of the inbox was never read: it reaches the model once the
    // stopped run ends (Claude Agent SDK interrupt()), with the stop as a fact before it.
    await vi.waitFor(() => expect(ofType(host.events, "run_end")).toHaveLength(2));
    expect(ofType(host.events, "run_end")[0]?.status).toBe("aborted");
    expect(userTexts(seen[0]!)).toEqual(["long search", STOPPED_FACT, "also check Munich"]);
  });

  it("a message typed after stop goes into the next run at once", async () => {
    const { faux, models, model } = fauxModels();
    const seen: TranscriptContext[] = [];
    await settle(faux, [
      fauxAssistantMessage(fauxToolCall("agent_run", {})),
      (context) => {
        seen.push(context);
        return fauxAssistantMessage("searching for A instead");
      },
    ]);
    // A search call slow to honour the stop keeps the lane stopping while the person types.
    const gate = deferred();
    const search = tool("agent_run", async () => {
      await gate.promise;
      return "stopped";
    });
    const inputs = memoryInputs();
    const host = track(
      startHost({
        openSession: memorySessions(),
        inputs,
        config: simpleConfig(models, model, [search]),
      }),
    );
    inputs.submit("message", "find ten engineers");
    host.notify();
    await vi.waitFor(() => expect(search.calls).toHaveLength(1));
    const stop = inputs.submit("stop");
    host.notify();
    await vi.waitFor(() => expect(inputs.delivered.has(stop.id)).toBe(true));
    // Pressed twice while stopping: still one stop.
    const again = inputs.submit("stop");
    host.notify();
    await vi.waitFor(() => expect(inputs.delivered.has(again.id)).toBe(true));
    const typed = inputs.submit("message", "change it to find A");
    host.notify();
    await vi.waitFor(() => expect(inputs.delivered.has(typed.id)).toBe(true));
    gate.resolve();

    await vi.waitFor(() => expect(ofType(host.events, "run_end")).toHaveLength(2));
    expect(ofType(host.events, "run_end").map((event) => event.status)).toEqual([
      "aborted",
      "completed",
    ]);
    expect(userTexts(seen[0]!)).toEqual([
      "find ten engineers",
      STOPPED_FACT,
      "change it to find A",
    ]);
  });

  it("a stop with nothing waiting starts no run", async () => {
    const { faux, models, model } = fauxModels();
    await settle(faux, [
      async (_context, options) => {
        await new Promise((resolve) => options?.signal?.addEventListener("abort", resolve));
        return fauxAssistantMessage("never seen");
      },
    ]);
    const inputs = memoryInputs();
    const host = track(
      startHost({ openSession: memorySessions(), inputs, config: simpleConfig(models, model) }),
    );
    inputs.submit("message", "find ten engineers");
    host.notify();
    await vi.waitFor(() => expect(faux.state.callCount).toBe(1));
    inputs.submit("stop");
    host.notify();
    await vi.waitFor(() => expect(ofType(host.events, "run_end")).toHaveLength(1));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(ofType(host.events, "run_start")).toHaveLength(1);
  });

  it("stop aborts only the run it names and ends a row no lane runs", async () => {
    const { faux, models, model } = fauxModels();
    await settle(faux, [
      async (_context, options) => {
        await new Promise((resolve) => options?.signal?.addEventListener("abort", resolve));
        return fauxAssistantMessage("never seen");
      },
    ]);
    const inputs = memoryInputs();
    const stale: string[] = [];
    const host = track(
      startHost({
        openSession: memorySessions(),
        inputs,
        config: simpleConfig(models, model),
        endStaleRun: async (runId) => {
          stale.push(runId);
        },
      }),
    );
    inputs.submit("message", "long search");
    host.notify();
    await vi.waitFor(() => expect(ofType(host.events, "run_start")).toHaveLength(1));
    const live = ofType(host.events, "run_start")[0]!.runId;
    const other = inputs.submit("stop");
    other.payload = { text: "", runId: "an-earlier-run" };
    host.notify();
    await vi.waitFor(() => expect(stale).toEqual(["an-earlier-run"]));
    expect(ofType(host.events, "run_end")).toHaveLength(0);
    const named = inputs.submit("stop");
    named.payload = { text: "", runId: live };
    host.notify();
    await vi.waitFor(() => expect(ofType(host.events, "run_end")).toHaveLength(1));
    expect(ofType(host.events, "run_end")[0]?.status).toBe("aborted");
  });

  it("logs a listener that failed on an event", async () => {
    const { faux, models, model } = fauxModels();
    await settle(faux, [fauxAssistantMessage("done")]);
    const logged = vi.spyOn(getLogger(), "error");
    const inputs = memoryInputs();
    const host = track(
      startHost({
        openSession: memorySessions(),
        inputs,
        config: simpleConfig(models, model),
        onEvent: (event) => {
          if (event.type === "run_end") throw new Error("run row not written");
        },
      }),
    );
    inputs.submit("message", "hi");
    host.notify();
    await vi.waitFor(() =>
      expect(logged).toHaveBeenCalledWith(
        "session.handler_error",
        expect.objectContaining({ event: "run_end", error: "run row not written" }),
      ),
    );
    logged.mockRestore();
  });

  it("stop during a slow tool that ignores the signal still ends the run", async () => {
    const { faux, models, model } = fauxModels();
    await settle(faux, [fauxAssistantMessage(fauxToolCall("agent_run", {}))]);
    const gate = deferred();
    const poll = tool("agent_run", async () => {
      await gate.promise;
      return "still running";
    });
    const inputs = memoryInputs();
    const host = track(
      startHost({
        openSession: memorySessions(),
        inputs,
        config: simpleConfig(models, model, [poll]),
      }),
    );
    inputs.submit("message", "find ten");
    host.notify();
    await vi.waitFor(() => expect(poll.calls).toHaveLength(1));
    const live = ofType(host.events, "run_start")[0]!.runId;
    const stop = inputs.submit("stop");
    stop.payload = { text: "", runId: live };
    host.notify();
    await vi.waitFor(() => expect(inputs.delivered.has(stop.id)).toBe(true));
    gate.resolve();
    await vi.waitFor(() => expect(ofType(host.events, "run_end")).toHaveLength(1));
    expect(ofType(host.events, "run_end")[0]?.status).toBe("aborted");
  });

  it("stop on an idle lane is a no-op", async () => {
    const { faux, models, model } = fauxModels();
    await settle(faux, []);
    const inputs = memoryInputs();
    const host = track(
      startHost({ openSession: memorySessions(), inputs, config: simpleConfig(models, model) }),
    );
    const stop = inputs.submit("stop");
    host.notify();
    await vi.waitFor(() => expect(inputs.delivered.has(stop.id)).toBe(true));
    expect(ofType(host.events, "run_start")).toHaveLength(0);
    expect(ofType(host.events, "handler_error")).toHaveLength(0);
  });

  it("after a crash the unfinished run ends: no replay, outcome unknown, no new model turn", async () => {
    const { faux, models, model } = fauxModels();
    await settle(faux, [
      fauxAssistantMessage(fauxToolCall("send_email", {})),
      fauxAssistantMessage("I could not confirm the email went out."),
    ]);
    const send = tool("send_email", () => never());
    const openSession = memorySessions();
    const inputs = memoryInputs();
    const first = track(
      startHost({ openSession, inputs, config: simpleConfig(models, model, [send]) }),
    );
    inputs.submit("message", "send it");
    first.notify();
    await vi.waitFor(() => expect(send.calls).toHaveLength(1));
    first.alive.value = false;
    expect(await first.done).toBe("lease_lost");
    expect(first.released.value).toBe(false);

    const resumed: string[] = [];
    const second = track(
      startHost({
        openSession,
        inputs,
        config: simpleConfig(models, model, [send]),
        previous: "expired",
        resumeRun: async (runId) => {
          resumed.push(runId);
        },
      }),
    );
    await vi.waitFor(() => expect(ofType(second.events, "run_end")).toHaveLength(1));
    // The run's bookkeeping is set up so its end is recorded, then Pi ends it.
    expect(resumed).toEqual([ofType(first.events, "run_start")[0]!.runId]);
    expect(send.calls).toHaveLength(1);
    const [ended] = ofType(second.events, "tool_end");
    expect(ended?.isError).toBe(true);
    expect(JSON.stringify(ended?.result.content)).toContain(INTERRUPTED);
    expect(ofType(second.events, "run_end")[0]?.status).toBe("aborted");
    expect(faux.state.callCount).toBe(1);
  });

  it("after a hand-back the unfinished run resumes and a safe tool replays", async () => {
    const { faux, models, model } = fauxModels();
    await settle(faux, [
      fauxAssistantMessage(fauxToolCall("artifact_read", {})),
      fauxAssistantMessage("done"),
    ]);
    let attempt = 0;
    const read = tool("artifact_read", async () => {
      attempt += 1;
      if (attempt === 1) return never();
      return "memory contents";
    });
    const openSession = memorySessions();
    const inputs = memoryInputs();
    const first = track(
      startHost({ openSession, inputs, config: simpleConfig(models, model, [read]) }),
    );
    inputs.submit("message", "what do you remember");
    first.notify();
    await vi.waitFor(() => expect(read.calls).toHaveLength(1));
    // A deploy drain: the turn does not finish within the quiesce time, the lease is handed back.
    expect(await first.stop()).toBe("released");

    // Pi emits no run_start for a run restored from storage; the new owner is told before the
    // lane continues it, so the run's tools and reply have somewhere to go.
    const resumed: Array<{ runId: string; eventsSoFar: number }> = [];
    const second = track(
      startHost({
        openSession,
        inputs,
        config: simpleConfig(models, model, [read]),
        previous: "handed_back",
        resumeRun: async (runId) => {
          resumed.push({ runId, eventsSoFar: second.events.length });
        },
      }),
    );
    await vi.waitFor(() => expect(ofType(second.events, "run_end")).toHaveLength(1));
    expect(ofType(second.events, "run_start")).toHaveLength(0);
    expect(resumed).toEqual([
      { runId: ofType(first.events, "run_start")[0]!.runId, eventsSoFar: 0 },
    ]);
    expect(read.calls).toHaveLength(2);
    // The effect key is the harness invocation id, unchanged across the replay.
    expect(read.calls[1]).toBe(read.calls[0]);
    const [ended] = ofType(second.events, "tool_end");
    expect(ended?.isError).toBe(false);
    expect(JSON.stringify(ended?.result.content)).toContain("memory contents");
    expect(ofType(second.events, "run_end")[0]?.status).toBe("completed");
  });

  it("duplicate delivery after crash is skipped by rakazoInputId", async () => {
    const { faux, models, model } = fauxModels();
    await settle(faux, [fauxAssistantMessage("answered once")]);
    const openSession = memorySessions();
    const inputs = memoryInputs();
    inputs.loseMarks();
    const first = track(startHost({ openSession, inputs, config: simpleConfig(models, model) }));
    const input = inputs.submit("message", "hello");
    first.notify();
    await vi.waitFor(() => expect(ofType(first.events, "run_end")).toHaveLength(1));
    expect(await first.stop()).toBe("released");
    expect(inputs.delivered.has(input.id)).toBe(false);

    const fresh = memoryInputs();
    fresh.rows.push(input);
    const second = track(
      startHost({ openSession, inputs: fresh, config: simpleConfig(models, model) }),
    );
    await vi.waitFor(() => expect(fresh.delivered.has(input.id)).toBe(true));
    expect(ofType(second.events, "run_start")).toHaveLength(0);
    expect(faux.state.callCount).toBe(1);
  });
});

describe("session guardrails", () => {
  it("unapproved send is blocked before execute", async () => {
    const { faux, models, model } = fauxModels();
    await settle(faux, [
      fauxAssistantMessage(fauxToolCall("send_email", {})),
      fauxAssistantMessage("waiting for approval"),
    ]);
    const send = tool("send_email", async () => "sent");
    const inputs = memoryInputs();
    const host = track(
      startHost({
        openSession: memorySessions(),
        inputs,
        config: simpleConfig(models, model, [send], {
          checkTool: ({ toolName }) =>
            toolName === "send_email" ? { reason: "Not approved." } : undefined,
        }),
      }),
    );
    inputs.submit("message", "email them");
    host.notify();
    await vi.waitFor(() => expect(ofType(host.events, "run_end")).toHaveLength(1));
    expect(send.calls).toHaveLength(0);
    const [ended] = ofType(host.events, "tool_end");
    expect(ended?.isError).toBe(true);
    expect(JSON.stringify(ended?.result.content)).toContain("Not approved.");
  });

  it("a returned error or MCP isError result reaches the model as an error result", async () => {
    const { faux, models, model } = fauxModels();
    const seen: { id: string; isError: boolean }[] = [];
    await settle(faux, [
      fauxAssistantMessage([
        fauxToolCall("returns_error", {}, { id: "returned" }),
        fauxToolCall("mcp_error", {}, { id: "mcp" }),
        fauxToolCall("succeeds", {}, { id: "ok" }),
      ]),
      (context) => {
        for (const message of context.messages)
          if (message.role === "toolResult")
            seen.push({ id: message.toolCallId, isError: message.isError });
        return fauxAssistantMessage("done");
      },
    ]);
    const returning = (name: string, details: unknown): AgentTool => ({
      name,
      label: name,
      description: `Test tool ${name}.`,
      parameters: Type.Object({}),
      async execute() {
        return { content: [{ type: "text", text: JSON.stringify(details) }], details };
      },
    });
    const inputs = memoryInputs();
    const host = track(
      startHost({
        openSession: memorySessions(),
        inputs,
        config: simpleConfig(models, model, [
          returning("returns_error", { error: "Mailbox not connected." }),
          returning("mcp_error", {
            isError: true,
            content: [{ type: "text", text: "Rate limit" }],
          }),
          returning("succeeds", { status: "saved" }),
        ]),
      }),
    );
    inputs.submit("message", "go");
    host.notify();
    await vi.waitFor(() => expect(ofType(host.events, "run_end")).toHaveLength(1));
    expect(seen).toEqual([
      { id: "returned", isError: true },
      { id: "mcp", isError: true },
      { id: "ok", isError: false },
    ]);
  });

  it("an own-mailbox send to someone stopped never reaches the connector", async () => {
    // The refusal moved from inside the Gmail send to the before_tool checks (class 9).
    const { faux, models, model } = fauxModels();
    await settle(faux, [
      fauxAssistantMessage(
        fauxToolCall("gmail_send_message", { to: ["Ada@x.test"], subject: "Hi", body: "Hello" }),
      ),
      fauxAssistantMessage("not sent"),
    ]);
    const send = tool("gmail_send_message", async () => "sent");
    const prisma = {
      thread: { findFirst: vi.fn(async () => ({ activeRecruitingRoleId: null })) },
      run: { findFirst: vi.fn(async () => ({ thread: { activeRecruitingRoleId: null } })) },
      mcpServer: { count: vi.fn(async () => 1) },
      externalEffect: {
        count: vi.fn(async () => 0),
        findUnique: vi.fn(async () => ({
          spaceId: "w1",
          kind: "outreach_contact_stop",
          status: "completed",
        })),
      },
    };
    const inputs = memoryInputs();
    const host = track(
      startHost({
        openSession: memorySessions(),
        inputs,
        config: simpleConfig(models, model, [send], {
          checkTool: createToolGate({
            prisma: prisma as never,
            spaceId: "w1",
            userId: "u1",
            threadId: "t1",
            graphical: false,
            route: (name) =>
              name === "gmail_send_message"
                ? { connectorId: "mcp", resourceId: "gmail-1", toolName: "send_message" }
                : undefined,
            disabledBuiltinTools: new Set(),
            loadOwnerToolRules: async () => [],
            connectedProviders: [],
            readOnly: () => false,
          }),
        }),
      }),
    );
    inputs.submit("message", "email Ada");
    host.notify();
    await vi.waitFor(() => expect(ofType(host.events, "run_end")).toHaveLength(1));
    expect(send.calls).toHaveLength(0);
    const [ended] = ofType(host.events, "tool_end");
    expect(ended?.isError).toBe(true);
    expect(JSON.stringify(ended?.result.content)).toContain(
      "Nothing was sent and no card was shown: ada@x.test",
    );
  });

  it("a tool the search finds is offered from the next step and called by its own name", async () => {
    const { faux, models, model } = fauxModels();
    const offered: string[][] = [];
    const step =
      (message: ReturnType<typeof fauxAssistantMessage>) => (context: TranscriptContext) => {
        // Pi states each tool set change as a system message in place (toolsAdded/toolsRemoved).
        const names = new Set<string>();
        for (const message of context.messages) {
          if (message.role !== "system") continue;
          for (const added of message.toolsAdded ?? []) names.add(added.name);
          for (const removed of message.toolsRemoved ?? []) names.delete(removed.name);
        }
        offered.push([...names].sort());
        return message;
      };
    await settle(faux, [
      step(fauxAssistantMessage(fauxToolCall("connectors_search_tools", { query: "lookup" }))),
      step(fauxAssistantMessage(fauxToolCall("lookup_contact", {}))),
      step(fauxAssistantMessage("found")),
    ]);
    const lookup = tool("lookup_contact", async () => "Ada");
    const inputs = memoryInputs();
    const host = track(
      startHost({
        openSession: memorySessions(),
        inputs,
        config: () =>
          buildSessionConfig({
            models,
            model,
            systemPrompt: "Test agent.",
            tools: [lookup],
            deferred: [
              {
                name: "lookup_contact",
                description: "Look up a contact",
                inputSchema: { type: "object" },
                deferred: true,
                route: { connectorId: "mcp", resourceId: "crm", toolName: "lookup_contact" },
              },
            ],
          }),
      }),
    );
    inputs.submit("message", "who is Ada");
    host.notify();
    await vi.waitFor(() => expect(ofType(host.events, "run_end")).toHaveLength(1));
    expect(offered[0]).toEqual(["connectors_search_tools"]);
    expect(offered[1]).toEqual(["connectors_search_tools", "lookup_contact"]);
    expect(lookup.calls).toHaveLength(1);
  });

  it("card tool terminates the run and its answer is the result of the call that asked", async () => {
    const { faux, models, model } = fauxModels();
    const seen: TranscriptContext[] = [];
    await settle(faux, [
      fauxAssistantMessage(fauxToolCall("ask_user", {}, { id: "ask-1" })),
      (context) => {
        seen.push(context);
        return fauxAssistantMessage("going with Berlin");
      },
    ]);
    const ask = tool("ask_user", async () => "Question shown.");
    const inputs = memoryInputs();
    const host = track(
      startHost({
        openSession: memorySessions(),
        inputs,
        config: simpleConfig(models, model, [ask], { cardTools: new Set(["ask_user"]) }),
      }),
    );
    inputs.submit("message", "find engineers");
    host.notify();
    await vi.waitFor(() => expect(ofType(host.events, "run_end")).toHaveLength(1));
    expect(faux.state.callCount).toBe(1);
    expect(ofType(host.events, "tool_end")[0]?.terminate).toBe(true);

    inputs.submit("cardAnswer", "Berlin", "person", {
      toolCallId: "ask-1",
      result: { answer: "Berlin" },
    });
    host.notify();
    await vi.waitFor(() => expect(ofType(host.events, "run_end")).toHaveLength(2));
    expect(ofType(host.events, "run_start")).toHaveLength(2);
    expect(userTexts(seen[0]!)).toEqual(["find engineers"]);
    expect(toolResults(seen[0]!)).toEqual([{ id: "ask-1", text: '{"answer":"Berlin"}' }]);
  });

  it("a new host returns a sibling question's response to the original tool call", async () => {
    const { faux, models, model } = fauxModels();
    const seen: TranscriptContext[] = [];
    await settle(faux, [
      fauxAssistantMessage([
        fauxToolCall("ask_user", {}, { id: "ask-city" }),
        fauxToolCall("ask_user", {}, { id: "ask-role" }),
      ]),
      (context) => {
        seen.push(context);
        return fauxAssistantMessage("Role noted");
      },
    ]);
    const ask = tool("ask_user", async () => "Question shown.");
    const inputs = memoryInputs();
    const settings = {
      openSession: memorySessions(),
      inputs,
      config: simpleConfig(models, model, [ask], { cardTools: new Set(["ask_user"]) }),
    };
    const host = track(startHost(settings));
    inputs.submit("message", "help me choose");
    host.notify();
    await vi.waitFor(() => expect(ofType(host.events, "run_end")).toHaveLength(1));
    await host.stop();
    inputs.submit("cardAnswer", "Engineer", "person", {
      toolCallId: "ask-role",
      result: { answer: "Engineer" },
    });
    const resumed = track(startHost(settings));
    resumed.notify();
    await vi.waitFor(() => expect(ofType(resumed.events, "run_end")).toHaveLength(1));
    expect(toolResults(seen[0]!)).toEqual([
      { id: "ask-city", text: "Question shown." },
      { id: "ask-role", text: '{"answer":"Engineer"}' },
    ]);
  });

  it("an answer that arrives while its card's run is still ending waits and is that call's result", async () => {
    const { faux, models, model } = fauxModels();
    const seen: TranscriptContext[] = [];
    await settle(faux, [
      fauxAssistantMessage(fauxToolCall("ask_user", {}, { id: "ask-1" })),
      (context) => {
        seen.push(context);
        return fauxAssistantMessage("going with Berlin");
      },
    ]);
    const ask = tool("ask_user", async () => "Question shown.");
    const inputs = memoryInputs();
    let answered = false;
    const host: ReturnType<typeof startHost> = track(
      startHost({
        openSession: memorySessions(),
        inputs,
        config: simpleConfig(models, model, [ask], { cardTools: new Set(["ask_user"]) }),
        onEvent: (event) => {
          // The card is shown and its run is still ending when the recruiter answers it.
          if (event.type === "tool_end" && event.terminate && !answered) {
            answered = true;
            inputs.submit("cardAnswer", "Berlin", "person", {
              toolCallId: "ask-1",
              result: { answer: "Berlin" },
              runId: event.runId,
            });
            host.notify();
          }
        },
      }),
    );
    inputs.submit("message", "find engineers");
    host.notify();
    await vi.waitFor(() => expect(ofType(host.events, "run_end")).toHaveLength(2));
    expect(faux.state.callCount).toBe(2);
    expect(userTexts(seen[0]!)).toEqual(["find engineers"]);
    expect(toolResults(seen[0]!)).toEqual([{ id: "ask-1", text: '{"answer":"Berlin"}' }]);
  });

  it("a takeover's hand-back is the result of the call that asked", async () => {
    const { faux, models, model } = fauxModels();
    const seen: TranscriptContext[] = [];
    await settle(faux, [
      fauxAssistantMessage(fauxToolCall("request_takeover", {}, { id: "takeover-1" })),
      (context) => {
        seen.push(context);
        return fauxAssistantMessage("signed in");
      },
    ]);
    const takeover = tool("request_takeover", async () => "Takeover requested.");
    const inputs = memoryInputs();
    const host = track(
      startHost({
        openSession: memorySessions(),
        inputs,
        config: simpleConfig(models, model, [takeover], {
          cardTools: new Set(["request_takeover"]),
        }),
      }),
    );
    inputs.submit("message", "sign in");
    host.notify();
    await vi.waitFor(() => expect(ofType(host.events, "run_end")).toHaveLength(1));
    inputs.submit("cardAnswer", "The user finished the login.", "user", {
      takeover: true,
      result: { takeover: "done", outcome: "The user finished the login." },
    });
    host.notify();
    await vi.waitFor(() => expect(ofType(host.events, "run_end")).toHaveLength(2));
    expect(toolResults(seen[0]!)).toEqual([
      {
        id: "takeover-1",
        text: '{"takeover":"done","outcome":"The user finished the login."}',
      },
    ]);
  });

  it("runs an allowed approval before its result is placed, and a denied one says so", async () => {
    const { faux, models, model } = fauxModels();
    const seen: TranscriptContext[] = [];
    const reply = (text: string) => (context: TranscriptContext) => {
      seen.push(context);
      return fauxAssistantMessage(text);
    };
    await settle(faux, [
      fauxAssistantMessage(fauxToolCall("send", {}, { id: "send-1" })),
      reply("sent"),
      fauxAssistantMessage(fauxToolCall("send", {}, { id: "send-2" })),
      reply("not sent"),
    ]);
    let cardsShown = 0;
    const send: AgentTool = {
      name: "send",
      label: "send",
      description: "Test send.",
      parameters: Type.Object({}),
      async execute() {
        return {
          content: [{ type: "text", text: "Waiting for approval." }],
          details: { approval: "paused", effectId: `effect-${++cardsShown}` },
          terminate: true,
        };
      },
    };
    const ran: string[] = [];
    const inputs = memoryInputs();
    const host = track(
      startHost({
        openSession: memorySessions(),
        inputs,
        config: simpleConfig(models, model, [send], { cardTools: new Set(["send"]) }),
        async runApproved(_operationId, _input, effectId) {
          ran.push(effectId);
          return { content: [{ type: "text", text: '{"sent":1}' }], isError: false };
        },
      }),
    );
    inputs.submit("message", "send it");
    host.notify();
    await vi.waitFor(() => expect(ofType(host.events, "run_end")).toHaveLength(1));
    inputs.submit("cardAnswer", "allow", "person", {
      toolCallId: "send-1",
      effectId: "effect-1",
      approved: true,
    });
    host.notify();
    await vi.waitFor(() => expect(ofType(host.events, "run_end")).toHaveLength(2));
    expect(ran).toEqual(["effect-1"]);
    expect(toolResults(seen[0]!)).toEqual([{ id: "send-1", text: '{"sent":1}' }]);

    inputs.submit("message", "send again");
    host.notify();
    await vi.waitFor(() => expect(ofType(host.events, "run_end")).toHaveLength(3));
    inputs.submit("cardAnswer", "Not now", "person", {
      toolCallId: "send-2",
      effectId: "effect-2",
      approved: false,
    });
    host.notify();
    await vi.waitFor(() => expect(ofType(host.events, "run_end")).toHaveLength(4));
    expect(ran).toEqual(["effect-1"]);
    expect(toolResults(seen[1]!)).toEqual([
      { id: "send-1", text: '{"sent":1}' },
      { id: "send-2", text: '{"approved":false,"answer":"Not now","ran":false}' },
    ]);
    expect(userTexts(seen[1]!)).toEqual(["send it", "send again"]);
  });

  // E14: Stop right after Approve reaches the approved send while it is still being set up, so
  // what has not gone out does not go out.
  it("stop pressed while an approved send is starting reaches that send", async () => {
    const { faux, models, model } = fauxModels();
    await settle(faux, [
      fauxAssistantMessage(fauxToolCall("send", {}, { id: "send-1" })),
      fauxAssistantMessage("stopped before sending"),
    ]);
    const send = sendCard("effect-1");
    const setup: { operationId?: string } = {};
    const aborted = deferred();
    const abortedRuns: string[] = [];
    const inputs = memoryInputs();
    const host = track(
      startHost({
        openSession: memorySessions(),
        inputs,
        config: simpleConfig(models, model, [send], { cardTools: new Set(["send"]) }),
        async runApproved(operationId) {
          setup.operationId = operationId;
          // The send's own signal: it waits to hear the stop before reaching the provider.
          await aborted.promise;
          return { content: [{ type: "text", text: '{"sent":0}' }], isError: true };
        },
        abortRun(runId) {
          abortedRuns.push(runId);
          aborted.resolve();
        },
      }),
    );
    inputs.submit("message", "send it");
    host.notify();
    await vi.waitFor(() => expect(ofType(host.events, "run_end")).toHaveLength(1));
    inputs.submit("cardAnswer", "allow", "person", {
      toolCallId: "send-1",
      effectId: "effect-1",
      approved: true,
    });
    host.notify();
    await vi.waitFor(() => expect(setup.operationId).toBeDefined());
    const stop = inputs.submit("stop");
    stop.payload = { text: "", runId: setup.operationId };
    host.notify();
    await vi.waitFor(() => expect(abortedRuns).toEqual([setup.operationId]));
    await vi.waitFor(() => expect(inputs.delivered.has(stop.id)).toBe(true));
  });

  it.each(["ask-1", undefined])("an old answer (%s) cannot replace a newer question of the same kind", async (toolCallId) => {
    const { faux, models, model } = fauxModels();
    const seen: TranscriptContext[] = [];
    await settle(faux, [
      fauxAssistantMessage(fauxToolCall("ask_user", {}, { id: "ask-1" })),
      fauxAssistantMessage(fauxToolCall("ask_user", {}, { id: "ask-next" })),
      (context) => {
        seen.push(context);
        return fauxAssistantMessage("Berlin it is");
      },
    ]);
    const ask = tool("ask_user", async () => "Question shown.");
    const inputs = memoryInputs();
    const host = track(
      startHost({
        openSession: memorySessions(),
        inputs,
        config: simpleConfig(models, model, [ask], { cardTools: new Set(["ask_user"]) }),
      }),
    );
    inputs.submit("message", "find engineers");
    host.notify();
    await vi.waitFor(() => expect(ofType(host.events, "run_end")).toHaveLength(1));
    inputs.submit("message", "also remote is fine");
    host.notify();
    await vi.waitFor(() => expect(ofType(host.events, "run_end")).toHaveLength(2));
    inputs.submit("cardAnswer", "Berlin", "person", {
      toolCallId,
      result: { answer: "Berlin" },
    });
    host.notify();
    await vi.waitFor(() => expect(ofType(host.events, "run_end")).toHaveLength(3));
    expect(userTexts(seen[0]!)).toEqual(["find engineers", "also remote is fine", "Berlin"]);
    expect(toolResults(seen[0]!)).toEqual([
      { id: "ask-1", text: "Question shown." },
      { id: "ask-next", text: "Question shown." },
    ]);
  });

  it("a message typed while cards wait answers them, an approval as not run", async () => {
    const { faux, models, model } = fauxModels();
    const seen: TranscriptContext[] = [];
    await settle(faux, [
      fauxAssistantMessage([
        fauxToolCall("send", {}, { id: "send-1" }),
        fauxToolCall("ask_user", {}, { id: "ask-1" }),
      ]),
      (context) => {
        seen.push(context);
        return fauxAssistantMessage("ok, not sent");
      },
    ]);
    const send: AgentTool = {
      name: "send",
      label: "send",
      description: "Test send.",
      parameters: Type.Object({}),
      async execute() {
        return {
          content: [{ type: "text", text: "Waiting for approval." }],
          details: { approval: "paused" },
          terminate: true,
        };
      },
    };
    const ran: string[] = [];
    const typed: string[] = [];
    const inputs = memoryInputs();
    const host = track(
      startHost({
        openSession: memorySessions(),
        inputs,
        config: simpleConfig(
          models,
          model,
          [send, tool("ask_user", async () => "Question shown.")],
          { cardTools: new Set(["send", "ask_user"]) },
        ),
        async runApproved(_operationId, _input, effectId) {
          ran.push(effectId);
          return { content: [{ type: "text", text: '{"sent":1}' }], isError: false };
        },
        async answeredInChat(answer) {
          typed.push(answer.text);
        },
      }),
    );
    inputs.submit("message", "send it");
    host.notify();
    await vi.waitFor(() => expect(ofType(host.events, "run_end")).toHaveLength(1));
    inputs.submit("message", "no, don't send it", "user");
    host.notify();
    await vi.waitFor(() => expect(ofType(host.events, "run_end")).toHaveLength(2));
    expect(ran).toEqual([]);
    // The cards record the typed words as their answer, so they read answered, not expired.
    expect(typed).toEqual(["no, don't send it"]);
    expect(toolResults(seen[0]!)).toEqual([
      { id: "send-1", text: '{"approved":false,"answer":"no, don\'t send it","ran":false}' },
      { id: "ask-1", text: '{"answer":"no, don\'t send it"}' },
    ]);
    expect(userTexts(seen[0]!)).toEqual(["send it"]);
  });

  it("a typed reply beside a send card names the card and the message, for the run it starts", async () => {
    const { faux, models, model } = fauxModels();
    const seen: TranscriptContext[] = [];
    await settle(faux, [
      fauxAssistantMessage(fauxToolCall("send", {}, { id: "send-1" })),
      (context) => {
        seen.push(context);
        return fauxAssistantMessage("ok");
      },
    ]);
    const offers: unknown[] = [];
    const ran: string[] = [];
    const inputs = memoryInputs();
    const host = track(
      startHost({
        openSession: memorySessions(),
        inputs,
        config: simpleConfig(models, model, [sendCard("effect-1")], {
          cardTools: new Set(["send"]),
        }),
        async runApproved(_operationId, _input, effectId) {
          ran.push(effectId);
          return { content: [{ type: "text", text: '{"sent":1}' }], isError: false };
        },
        async offerConfirmation(offer) {
          offers.push(offer);
        },
      }),
    );
    inputs.submit("message", "email Ada");
    host.notify();
    await vi.waitFor(() => expect(ofType(host.events, "run_end")).toHaveLength(1));
    inputs.submit("message", "yes send it", "user");
    host.notify();
    await vi.waitFor(() => expect(ofType(host.events, "run_end")).toHaveLength(2));
    expect(ran).toEqual([]);
    expect(toolResults(seen[0]!)).toEqual([
      {
        id: "send-1",
        text: '{"approved":false,"answer":"yes send it","ran":false,"card":"effect-1","message":"message-2"}',
      },
    ]);
    const second = ofType(host.events, "run_start")[1]!.runId;
    expect(offers).toEqual([{ runId: second, effectIds: ["effect-1"], messageId: "message-2" }]);
  });

  it("a press after the conversation moved on runs nothing and reaches the run as words with the card", async () => {
    const { faux, models, model } = fauxModels();
    const seen: TranscriptContext[] = [];
    await settle(faux, [
      fauxAssistantMessage(fauxToolCall("send", {}, { id: "send-1" })),
      fauxAssistantMessage("noted"),
      (context) => {
        seen.push(context);
        return fauxAssistantMessage("ok");
      },
    ]);
    const offers: unknown[] = [];
    const ran: string[] = [];
    const inputs = memoryInputs();
    const host = track(
      startHost({
        openSession: memorySessions(),
        inputs,
        config: simpleConfig(models, model, [sendCard("effect-1")], {
          cardTools: new Set(["send"]),
        }),
        async runApproved(_operationId, _input, effectId) {
          ran.push(effectId);
          return { content: [{ type: "text", text: '{"sent":1}' }], isError: false };
        },
        async offerConfirmation(offer) {
          offers.push(offer);
        },
      }),
    );
    inputs.submit("message", "email Ada");
    host.notify();
    await vi.waitFor(() => expect(ofType(host.events, "run_end")).toHaveLength(1));
    // A wake moves the conversation on past the card.
    inputs.submit("message", "a reply arrived", "wake");
    host.notify();
    await vi.waitFor(() => expect(ofType(host.events, "run_end")).toHaveLength(2));
    inputs.submit("cardAnswer", "Send", "person", { effectId: "effect-1", approved: true });
    host.notify();
    await vi.waitFor(() => expect(ofType(host.events, "run_end")).toHaveLength(3));
    expect(ran).toEqual([]);
    const third = ofType(host.events, "run_start")[2]!.runId;
    expect(offers).toEqual([{ runId: third, effectIds: ["effect-1"], press: true }]);
    const last = seen[0]!.messages.at(-1) as { content: { type: string; text: string }[] };
    expect(last.content.slice(0, 2)).toEqual([
      { type: "text", text: "Send" },
      { type: "text", text: '{"card":"effect-1","approved":true}' },
    ]);
    // No tool output reaches a user message.
    expect(JSON.stringify(seen[0]!.messages.filter((m) => m.role === "user"))).not.toContain(
      "sent",
    );
  });

  it("a press while a run is live is steered into that run, which alone may confirm it", async () => {
    const { faux, models, model } = fauxModels();
    const release = deferred();
    await settle(faux, [
      fauxAssistantMessage(fauxToolCall("send", {}, { id: "send-1" })),
      fauxAssistantMessage(fauxToolCall("artifact_read", {}, { id: "read-1" })),
      fauxAssistantMessage("done"),
    ]);
    const offers: unknown[] = [];
    const ran: string[] = [];
    const inputs = memoryInputs();
    const host = track(
      startHost({
        openSession: memorySessions(),
        inputs,
        config: simpleConfig(
          models,
          model,
          [sendCard("effect-1"), tool("artifact_read", () => release.promise.then(() => "read"))],
          { cardTools: new Set(["send"]) },
        ),
        async runApproved(_operationId, _input, effectId) {
          ran.push(effectId);
          return { content: [{ type: "text", text: '{"sent":1}' }], isError: false };
        },
        async offerConfirmation(offer) {
          offers.push(offer);
        },
      }),
    );
    inputs.submit("message", "email Ada");
    host.notify();
    await vi.waitFor(() => expect(ofType(host.events, "run_end")).toHaveLength(1));
    inputs.submit("message", "and look at the notes", "wake");
    host.notify();
    await vi.waitFor(() => expect(ofType(host.events, "run_start")).toHaveLength(2));
    const live = ofType(host.events, "run_start")[1]!.runId;
    inputs.submit("cardAnswer", "Send", "person", { effectId: "effect-1", approved: true });
    host.notify();
    await vi.waitFor(() => expect(offers).toHaveLength(1));
    release.resolve();
    await vi.waitFor(() => expect(ofType(host.events, "run_end")).toHaveLength(2));
    expect(ran).toEqual([]);
    expect(offers).toEqual([{ runId: live, effectIds: ["effect-1"], press: true }]);
    expect(ofType(host.events, "run_start")).toHaveLength(2);
  });

  // 12-19 (no blocks on the recruiter): a run's spend never stops its tools; only the account's
  // monthly cap refuses paid calls (tool-checks.ts).
  const overLimitRun = async (third: FauxResponseStep) => {
    const { faux, models, model } = fauxModels();
    const seen: string[][] = [];
    await settle(faux, [
      fauxAssistantMessage(fauxToolCall("lookup", {})),
      async (context) => {
        seen.push(toolResults(context).map((result) => result.text));
        return fauxAssistantMessage(fauxToolCall("lookup", {}));
      },
      third,
    ]);
    const inputs = memoryInputs();
    let host: HostHandle;
    // A paid lookup's cost recorded against the running operation.
    const lookup = tool("lookup", async () => {
      await host.lane().recordUsage(
        {
          input: 0,
          output: 0,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 0,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 2 },
        },
        undefined,
        BACKGROUND_CONTEXT,
      );
      return "found 3";
    });
    host = track(
      startHost({
        openSession: memorySessions(),
        inputs,
        config: simpleConfig(models, model, [lookup]),
      }),
    );
    inputs.submit("message", "search everything");
    host.notify();
    await vi.waitFor(() => expect(ofType(host.events, "run_end")).toHaveLength(1));
    return { host, lookup, seen };
  };

  it("a run that has spent a lot keeps running the tools it calls", async () => {
    const { host, lookup, seen } = await overLimitRun(fauxAssistantMessage("Found 6."));
    expect(lookup.calls).toHaveLength(2);
    expect(seen[0]).toEqual(["found 3"]);
    expect(ofType(host.events, "run_end")[0]?.status).not.toBe("aborted");
    expect(JSON.stringify(lastReply(host.events))).toContain("Found 6.");
  });
});

/** The runtime caches the first catalog it reads, so every test's providers join that one. */
function sharedCatalog(): MutableModels {
  catalog.models ??= createModels();
  return catalog.models as MutableModels;
}

function accountRequest(provider: string, id: string): AccountModelRequest {
  return {
    model: { provider, id, apiKey: "test-key" },
    tools: [],
  } as unknown as AccountModelRequest;
}

function accountConfig(
  account: AccountModels,
  modelFor?: SessionConfig["modelFor"],
): () => SessionConfig {
  return () =>
    buildSessionConfig({
      ...account,
      systemPrompt: "Test agent.",
      tools: [],
      retry: { enabled: true, maxRetries: 1, baseDelayMs: 1, maxAgentDelayMs: 10 },
      ...(modelFor ? { modelFor } : {}),
    });
}

function lastReply(events: HarnessEvent[]) {
  return ofType(events, "message_end")
    .filter((event) => event.message.role === "assistant")
    .at(-1)?.message;
}

describe("account models", () => {
  // P19: a model the price table leaves at zero is charged at the table's highest rates.
  it("charges a model with no price at the price table's highest rates, never $0", () => {
    const priced = fauxProvider({
      provider: "acct-priced",
      models: [{ id: "p1", cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 } }],
    });
    const free = fauxProvider({ provider: "acct-unpriced", models: [{ id: "u1" }] });
    const shared = sharedCatalog();
    shared.setProvider(priced.provider);
    shared.setProvider(free.provider);
    const highest = { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 };
    const account = createAccountModels(accountRequest("acct-unpriced", "u1"));
    expect(account?.model.cost).toEqual(highest);
    expect(account?.add({ provider: "acct-priced", id: "p1", apiKey: "k" })?.cost).toEqual(highest);
    expect(
      createAccountModels(accountRequest("acct-priced", "p1"))?.add({
        provider: "acct-unpriced",
        id: "u1",
        apiKey: "k",
      })?.cost,
    ).toEqual(highest);
  });

  it("refuses a model with no price when the price table has none to charge", () => {
    const free = fauxProvider({ provider: "acct-no-table", models: [{ id: "n1" }] });
    const saved = catalog.models;
    const empty = createModels();
    empty.setProvider(free.provider);
    // The runtime keeps the catalog it read first, so the model still resolves there.
    sharedCatalog().setProvider(free.provider);
    catalog.models = empty;
    try {
      expect(createAccountModels(accountRequest("acct-no-table", "n1"))).toBeUndefined();
    } finally {
      catalog.models = saved;
    }
  });

  it("a stream that goes silent after its headers is cut and retried", async () => {
    const silent = fauxProvider({ provider: "acct-silent", models: [{ id: "s1" }] });
    let calls = 0;
    const stalls: Provider = {
      id: silent.provider.id,
      name: silent.provider.name,
      auth: silent.provider.auth,
      getModels: () => silent.provider.getModels(),
      stream: (model, context, options) => silent.provider.stream(model, context, options),
      streamSimple: (model, context, options) => {
        calls += 1;
        if (calls > 1) return silent.provider.streamSimple(model, context, options);
        // Headers arrive, then nothing: the staging 11-16 hang.
        const stream = new AssistantMessageEventStream();
        const partial = fauxAssistantMessage("");
        void Promise.resolve(options?.onResponse?.({ status: 200, headers: {} }, model)).then(() =>
          stream.push({ type: "start", partial }),
        );
        options?.signal?.addEventListener(
          "abort",
          () => {
            const aborted = { ...partial, stopReason: "aborted" as const };
            stream.push({ type: "error", reason: "aborted", error: aborted });
            stream.end(aborted);
          },
          { once: true },
        );
        return stream;
      },
    };
    sharedCatalog().setProvider(stalls);
    silent.setResponses([fauxAssistantMessage("answered after the stall")]);
    const account = createAccountModels(accountRequest("acct-silent", "s1"), {
      firstEventMs: 50,
      retryFirstEventMs: 50,
      idleMs: 50,
      totalMs: 1_000,
    });
    const inputs = memoryInputs();
    const host = track(
      startHost({ openSession: memorySessions(), inputs, config: accountConfig(account!) }),
    );
    inputs.submit("message", "hello");
    host.notify();
    await vi.waitFor(() => expect(ofType(host.events, "run_end")).toHaveLength(1), {
      timeout: 3_000,
    });
    expect(calls).toBe(2);
    expect(ofType(host.events, "retry_scheduled")).toHaveLength(1);
    expect(JSON.stringify(lastReply(host.events))).toContain("answered after the stall");
    expect(ofType(host.events, "run_end")[0]?.status).toBe("completed");
  });

  it("a routine's model pin is read when its input is delivered", async () => {
    const main = fauxProvider({ provider: "acct-main", models: [{ id: "m1" }] });
    const pinned = fauxProvider({ provider: "acct-pinned", models: [{ id: "x1" }] });
    const shared = sharedCatalog();
    shared.setProvider(main.provider);
    shared.setProvider(pinned.provider);
    main.setResponses([fauxAssistantMessage("the agent's own model")]);
    pinned.setResponses([fauxAssistantMessage("the routine's model")]);
    const account = createAccountModels(accountRequest("acct-main", "m1"))!;
    const inputs = memoryInputs();
    const host = track(
      startHost({
        openSession: memorySessions(),
        inputs,
        config: accountConfig(account, async (pin) => {
          const model = pin
            ? account.add({ provider: pin.modelProvider, id: pin.modelId, apiKey: "test-key" })
            : account.model;
          return model ? { model } : undefined;
        }),
      }),
    );
    inputs.submit("message", "daily check", "routine", {
      modelPin: { modelProvider: "acct-pinned", modelId: "x1", thinkingLevel: null },
    });
    host.notify();
    await vi.waitFor(() => expect(ofType(host.events, "run_end")).toHaveLength(1));
    expect(pinned.state.callCount).toBe(1);
    expect(main.state.callCount).toBe(0);

    inputs.submit("message", "hello");
    host.notify();
    await vi.waitFor(() => expect(ofType(host.events, "run_end")).toHaveLength(2));
    expect(main.state.callCount).toBe(1);
    expect(JSON.stringify(lastReply(host.events))).toContain("the agent's own model");
  });

  it("a run after a reload starts on the agent's changed model", async () => {
    const first = fauxProvider({
      provider: "acct-first",
      models: [{ id: "f1", cost: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 } }],
    });
    const changed = fauxProvider({
      provider: "acct-changed",
      models: [{ id: "c1", cost: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 } }],
    });
    const shared = sharedCatalog();
    shared.setProvider(first.provider);
    shared.setProvider(changed.provider);
    first.setResponses([fauxAssistantMessage("on the first model")]);
    changed.setResponses([fauxAssistantMessage("on the changed model")]);
    // Each load builds its models from the agent's setting as it is then (session-load.ts).
    let setting = { provider: "acct-first", id: "f1" };
    const config = () => {
      const account = createAccountModels(accountRequest(setting.provider, setting.id))!;
      return accountConfig(account, async () => {
        const model = account.add({ ...setting, apiKey: "test-key" });
        return model ? { model } : undefined;
      })();
    };
    const inputs = memoryInputs();
    const host = track(startHost({ openSession: memorySessions(), inputs, config }));
    inputs.submit("message", "hello");
    host.notify();
    await vi.waitFor(() => expect(ofType(host.events, "run_end")).toHaveLength(1));
    expect(first.state.callCount).toBe(1);

    setting = { provider: "acct-changed", id: "c1" };
    inputs.submit("message", "again");
    host.notify();
    await vi.waitFor(() => expect(ofType(host.events, "run_end")).toHaveLength(2));
    expect(ofType(host.events, "run_end")[1]?.status).toBe("completed");
    expect(changed.state.callCount).toBe(1);
    expect(JSON.stringify(lastReply(host.events))).toContain("on the changed model");
  });

  it("leaves repeating the same model to the lane's own retry", async () => {
    const primary = fauxProvider({ provider: "acct-only", models: [{ id: "p1" }] });
    // The runtime caches the first catalog it reads, so this provider joins it.
    const shared =
      (catalog.models as ReturnType<typeof createModels> | undefined) ?? createModels();
    shared.setProvider(primary.provider);
    catalog.models = shared;
    primary.setResponses([
      fauxAssistantMessage("", { stopReason: "error", errorMessage: "503 Service Unavailable" }),
      fauxAssistantMessage("answered on the retry"),
    ]);
    const request = {
      model: { provider: "acct-only", id: "p1", apiKey: "test-key" },
      tools: [],
    } as unknown as Pick<AgentRunRequest, "model" | "tools">;
    const account = createAccountModels(request);
    const inputs = memoryInputs();
    const host = track(
      startHost({
        openSession: memorySessions(),
        inputs,
        config: () =>
          buildSessionConfig({
            models: account!.models,
            model: account!.model,
            systemPrompt: "Test agent.",
            tools: [],
            retry: { enabled: true, maxRetries: 1, baseDelayMs: 1, maxAgentDelayMs: 10 },
          }),
      }),
    );
    inputs.submit("message", "hello");
    host.notify();
    await vi.waitFor(() => expect(ofType(host.events, "run_end")).toHaveLength(1));
    expect(primary.state.callCount).toBe(2);
    expect(ofType(host.events, "retry_scheduled")).toHaveLength(1);
    expect(ofType(host.events, "run_end")[0]?.status).toBe("completed");
  });
});

describe("the runner's card press", () => {
  const scope: ToolScope = {
    spaceId: "space",
    userId: "user",
    botId: "bot",
    threadId: "thread",
    sessionId: "session-1",
    roleId: "role",
    hideVendors: true,
  };

  function pressed(options: { blocked?: string; failed?: string } = {}) {
    const { faux, models, model } = fauxModels();
    const dispatched: { request: unknown; effectId: string; invocationId: string }[] = [];
    const send: SendToolDefinition = {
      name: "send_email",
      description: "Sends one email.",
      parameters: Type.Object({ to: Type.String() }),
      family: "connector",
      effect: "send",
      prepareSend: async (args) => ({
        request: { to: String(args.to) },
        card: { title: "Email", recipients: [String(args.to)], content: "Hi" },
      }),
      async dispatch(request, call, effectId) {
        dispatched.push({ request, effectId, invocationId: call.invocationId });
        if (options.failed) return { status: "unknown", result: { error: options.failed } };
        return { status: "sent", result: { sent: 1, to: (request as { to: string }).to } };
      },
    };
    const services: ToolServices = {
      effects: { claim: vi.fn(), complete: vi.fn() },
      confirmation: {
        parameter: { type: "object" },
        split: (args) => ({ args }),
        decide: async () => ({
          kind: "card",
          effectId: "effect-1",
          result: {
            content: [{ type: "text", text: "Waiting for the recruiter's confirmation." }],
            details: { approval: "paused", effectId: "effect-1" },
          },
        }),
      },
    };
    const config = buildSessionConfig({
      models,
      model,
      systemPrompt: "Test agent.",
      tools: [],
      toolSet: buildToolSet([send], { services }),
      toolContext: async () => scope,
      guardrails: {
        cardTools: new Set(["send_email"]),
        ...(options.blocked ? { checkTool: () => ({ reason: options.blocked! }) } : {}),
      },
    });
    const prisma = {
      externalEffect: {
        findFirst: async ({ where }: { where: { id: string; spaceId: string } }) =>
          where.id === "effect-1" && where.spaceId === scope.spaceId
            ? {
                id: "effect-1",
                kind: "send_email",
                request: { to: "ada@x.test" },
                idempotencyKey: '["pi-tool","main","send-1"]',
              }
            : null,
      },
    } as never;
    return { faux, config, dispatched, services, prisma };
  }

  async function press(options: { blocked?: string; failed?: string } = {}) {
    const { faux, config, dispatched, services, prisma } = pressed(options);
    const seen: TranscriptContext[] = [];
    await settle(faux, [
      fauxAssistantMessage(fauxToolCall("send_email", { to: "ada@x.test" }, { id: "send-1" })),
      (context: TranscriptContext) => {
        seen.push(context);
        return fauxAssistantMessage("done");
      },
    ]);
    const inputs = memoryInputs();
    const controller = new AbortController();
    const host = track(
      startHost({
        openSession: memorySessions(),
        inputs,
        config: () => config,
        runApproved: async (operationId, input, effectId) =>
          runApprovedCall(
            { prisma, services, config, scope: await piToolScope(config), signal: controller.signal },
            operationId,
            input,
            effectId,
          ),
      }),
    );
    inputs.submit("message", "send it");
    host.notify();
    await vi.waitFor(() => expect(ofType(host.events, "run_end")).toHaveLength(1));
    expect(dispatched).toEqual([]);
    inputs.submit("cardAnswer", "Send", "person", { effectId: "effect-1", approved: true });
    host.notify();
    await vi.waitFor(() => expect(ofType(host.events, "run_end")).toHaveLength(2));
    const errors = seen[0]!.messages.flatMap((message) =>
      message.role === "toolResult" ? [message.isError] : [],
    );
    return { dispatched, results: toolResults(seen[0]!), errors };
  }

  it("runs the tool's own dispatch once and its result replaces the card's placeholder", async () => {
    const { dispatched, results } = await press();
    expect(dispatched).toEqual([
      {
        request: { to: "ada@x.test" },
        effectId: "effect-1",
        invocationId: '["pi-tool","main","send-1"]',
      },
    ]);
    expect(results).toEqual([{ id: "send-1", text: '{"sent":1,"to":"ada@x.test"}' }]);
  });

  it("meets the session's checks again, and a refused press sends nothing and says why", async () => {
    const { dispatched, results } = await press({ blocked: "The daily send limit is reached." });
    expect(dispatched).toEqual([]);
    expect(results).toEqual([{ id: "send-1", text: "The daily send limit is reached." }]);
  });

  it("resolves Pi approval scope with the background context", async () => {
    const toolContext = vi.fn(async () => scope);
    expect(await piToolScope({ toolContext })).toBe(scope);
    expect(toolContext).toHaveBeenCalledExactlyOnceWith(BACKGROUND_CONTEXT);
    expect(await piToolScope({})).toBeUndefined();
  });

  // The cards waiting in production at the cut-over, by kind: each goes to its send tool's own
  // dispatch, or is closed with nothing run (a retired tool, one that no longer asks, or one
  // with no tool here, such as the removed Cal.com booking).
  it("maps every waiting card kind to its send tool, or closes it with nothing run", async () => {
    const dispatched: string[] = [];
    const sendTool = (
      name: string,
      extra: Partial<SendToolDefinition> = {},
    ): SendToolDefinition => ({
      name,
      description: name,
      parameters: Type.Object({}),
      family: "connector",
      effect: "send",
      prepareSend: async () => ({
        request: {},
        card: { title: name, recipients: [], content: "" },
      }),
      async dispatch(_request, call, effectId) {
        expect(call.scope).toBe(scope);
        expect(call.invocationId).toBe("k");
        dispatched.push(`${name}:${effectId}`);
        return { status: "sent", result: { sent: 1 } };
      },
      ...extra,
    });
    const action = (name: string, effect: "read" | "internal") => ({
      name,
      description: name,
      parameters: Type.Object({}),
      family: "recruiting" as const,
      effect,
      run: async () => {
        throw new Error(`${name} must not run from a card`);
      },
    });
    const services: ToolServices = {
      effects: { claim: vi.fn(), complete: vi.fn() },
      confirmation: { parameter: { type: "object" }, split: (args) => ({ args }), decide: vi.fn() },
    };
    const toolSet = buildToolSet(
      [
        sendTool("instantly__instantly__activate_campaign"),
        sendTool("recruiting_scheduling", {
          dispatches: (effect) =>
            Boolean(
              effect.result &&
                typeof effect.result === "object" &&
                "schedulingApprovalEvidence" in effect.result,
            ),
        }),
        action("recruiting_role", "internal"),
        action("recruiting_research", "internal"),
        action("mcp__people-search__agent_run", "read"),
        action("mcp__people-search__web_search_advanced_exa", "read"),
      ],
      { services },
    );
    const closed: { id: string; status: string }[] = [];
    const effects = new Map<string, { kind: string; result: unknown }>();
    const prisma = {
      externalEffect: {
        findFirst: async ({ where }: { where: { id: string } }) => {
          expect(where).toMatchObject({ spaceId: scope.spaceId, run: { threadId: scope.threadId } });
          const row = effects.get(where.id);
          return row
            ? { id: where.id, kind: row.kind, request: {}, result: row.result, idempotencyKey: "k" }
            : null;
        },
        updateMany: async ({
          where,
          data,
        }: {
          where: { id: string };
          data: { status: string };
        }) => {
          closed.push({ id: where.id, status: data.status });
          return { count: 1 };
        },
      },
    } as never;
    const unavailable = await runApprovedCall(
      { prisma, services, config: { toolSet }, scope: undefined, signal: new AbortController().signal },
      "run-1",
      null,
      "missing-scope",
    );
    expect(unavailable).toMatchObject({
      isError: true,
      content: [{ text: "This session's tools cannot run an approved action." }],
    });
    const table: [kind: string, result: unknown, outcome: "dispatch" | "closed"][] = [
      ["instantly__instantly__activate_campaign", null, "dispatch"],
      ["mcp__google-calendar__create_event", { schedulingApprovalEvidence: {} }, "dispatch"],
      ["recruiting_role", null, "closed"],
      ["save_shared_memory", null, "closed"],
      ["mcp__cal-com__create_booking", null, "closed"],
      ["mcp__cal-com__reschedule_booking", null, "closed"],
      ["recruiting_scheduling_plan", null, "closed"],
      ["mcp__people-search__agent_run", null, "closed"],
      ["mcp__people-search__web_search_advanced_exa", null, "closed"],
      ["recruiting_request_approval", null, "closed"],
      ["recruiting_research", null, "closed"],
      ["connectors_search_tools", null, "closed"],
      ["write_file", null, "closed"],
      ["computer_act", null, "closed"],
      ["completion_email", null, "closed"],
    ];
    for (const [index, [kind, result, outcome]] of table.entries()) {
      const id = `effect-${index}`;
      effects.set(id, { kind, result });
      const before = dispatched.length;
      const answer = await runApprovedCall(
        {
          prisma,
          services,
          config: { toolSet },
          scope,
          signal: new AbortController().signal,
        },
        "run-1",
        {} as SessionInputRow,
        id,
      );
      if (outcome === "dispatch") {
        expect(dispatched.length, kind).toBe(before + 1);
        expect(
          closed.some((row) => row.id === id),
          kind,
        ).toBe(false);
      } else {
        expect(dispatched.length, kind).toBe(before);
        expect(closed, kind).toContainEqual({ id, status: "cancelled" });
        expect(answer, kind).toEqual({
          content: [{ type: "text", text: NO_LONGER_AVAILABLE }],
          isError: true,
        });
      }
    }
  });

  it("a dispatch that reports a failure is the card call's error result", async () => {
    const { dispatched, results, errors } = await press({ failed: "Mailbox rejected the send." });
    expect(dispatched).toHaveLength(1);
    expect(results.map(({ id }) => id)).toEqual(["send-1"]);
    expect(JSON.parse(results[0]!.text)).toMatchObject({
      deliveryStatus: "unknown",
      providerResult: { error: "Mailbox rejected the send." },
    });
    expect(errors).toEqual([true]);
  });
});

describe("driveAsSessionAccount", () => {
  it("drives an existing session as its account and leaves a missing one alone", async () => {
    const findUnique = vi.fn(async ({ where }: { where: { id: string } }) =>
      where.id === "session-a" ? { userId: "user-a", spaceId: "space-a" } : null,
    );
    const drive = vi.fn(async () => "released" as const);
    const prisma = { conversationSession: { findUnique } } as unknown as Parameters<
      typeof driveAsSessionAccount
    >[0];
    const driven = driveAsSessionAccount(prisma, drive);
    const signal = new AbortController().signal;
    expect(await driven("missing", signal)).toBe("not_owner");
    expect(drive).not.toHaveBeenCalled();
    expect(await driven("session-a", signal)).toBe("released");
    expect(drive).toHaveBeenCalledWith("session-a", signal);
  });
});
