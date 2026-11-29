import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { builtinAgentTools } from "./builtin-tools.js";

const fakeAgentState = vi.hoisted(() => ({
  thinkingLevels: [] as string[],
  transforms: [] as Array<(messages: AgentMessage[]) => Promise<AgentMessage[]>>,
  models: [] as Array<{
    id: string;
    provider: string;
    reasoning: boolean;
    contextWindow?: number;
    maxTokens?: number;
  }>,
  sessionIds: [] as Array<string | undefined>,
  failPrompt: false,
  abortCalls: 0,
  emitAssistantMessage: false,
  levelAfterFirstMessage: undefined as string | undefined,
}));

type FakeAgentTool = {
  name: string;
  execute: (toolCallId: string, params: Record<string, unknown>) => Promise<unknown>;
};

vi.mock("@earendil-works/pi-agent-core", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  Agent: class {
    state: { errorMessage: undefined; messages: never[]; thinkingLevel?: string } = {
      errorMessage: undefined,
      messages: [],
    };
    private readonly tools: FakeAgentTool[];
    private listeners: Array<(event: unknown) => unknown> = [];

    constructor(options: {
      sessionId?: string;
      transformContext: (messages: AgentMessage[]) => Promise<AgentMessage[]>;
      initialState: {
        thinkingLevel: string;
        tools: FakeAgentTool[];
        model: (typeof fakeAgentState.models)[number];
      };
    }) {
      this.tools = options.initialState.tools;
      this.state.thinkingLevel = options.initialState.thinkingLevel;
      fakeAgentState.transforms.push(options.transformContext);
      fakeAgentState.sessionIds.push(options.sessionId);
      fakeAgentState.thinkingLevels.push(options.initialState.thinkingLevel);
      fakeAgentState.models.push(options.initialState.model);
    }

    subscribe(listener: (event: unknown) => unknown) {
      this.listeners.push(listener);
    }
    async prompt() {
      if (fakeAgentState.failPrompt) throw new Error("prompt failed");
      if (fakeAgentState.emitAssistantMessage) {
        const message = { role: "assistant", content: [], timestamp: Date.now() };
        for (const listener of this.listeners) await listener({ type: "message_end", message });
        fakeAgentState.levelAfterFirstMessage = this.state.thinkingLevel;
        return;
      }
    }
    async waitForIdle() {}
    abort() {
      fakeAgentState.abortCalls += 1;
    }
  },
}));

vi.mock("@earendil-works/pi-ai/providers/all", () => ({
  builtinModels: () => ({
    getModel: (_provider: string, modelId: string) => {
      if (modelId === "reasoning-model") return { provider: "test", id: modelId, reasoning: true };
      if (modelId === "plain-model") return { provider: "test", id: modelId, reasoning: false };
      if (modelId === "grok-4.6") {
        return {
          provider: "xai",
          id: modelId,
          reasoning: true,
          thinkingLevelMap: {
            off: null,
            minimal: null,
            low: "low",
            medium: "medium",
            high: "high",
            xhigh: "xhigh",
            max: null,
          },
        };
      }
      return undefined;
    },
    streamSimple: () => {
      throw new Error("the fake agent must not call a provider");
    },
  }),
}));

vi.mock("./pi-current-models.js", () => ({
  supplementPiModels: (models: unknown) => models,
}));

vi.mock("./pi-local-provider.js", () => ({
  registerLocalProvider: (models: unknown) => models,
}));

vi.mock("./pi-openai-compatible-provider.js", () => ({
  OPENAI_COMPATIBLE_PROVIDER_ID: "openai-compatible",
  registerOpenAiCompatibleCatalog: (models: unknown) => models,
  registerOpenAiCompatibleRuntime: (models: unknown) => models,
}));

import { PiAgentRuntime } from "./pi-runtime.js";

async function runWithModel(
  modelId: string,
  provider = "test",
  signal = new AbortController().signal,
  thinkingLevel?: "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max" | null,
  resolveModel?: (
    provider: string,
    modelId: string,
  ) => Promise<{
    provider: string;
    id: string;
    apiKey?: string;
    maxImagesPerPrompt?: number;
    thinkingLevel?: "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max" | null;
  }>,
  maxImagesPerPrompt?: number,
  limits?: { contextWindow?: number; maxTokens?: number },
) {
  const runtime = new PiAgentRuntime();
  for await (const _event of runtime.run(
    {
      botId: "b",
      threadId: "t",
      runId: "r",
      prompt: "hello",
      instructions: "",
      history: [],
      tools: builtinAgentTools,
      model: {
        provider,
        id: modelId,
        thinkingLevel,
        maxImagesPerPrompt,
        ...limits,
      },
      executeTool: vi.fn(async () => ({ ok: true })),
      resolveModel,
    },
    {
      operationId: "1",
      traceId: "1",
      spaceId: "w",
      userId: "u",
      signal,
    },
  )) {
    // Exhaust the runtime event stream so the run completes.
  }
  return fakeAgentState.thinkingLevels;
}

describe("Pi agent thinking level", () => {
  it("uses saved generic limits for a configured newer model without environment selection", async () => {
    await runWithModel(
      "fixture/newer-model",
      "openrouter",
      new AbortController().signal,
      undefined,
      undefined,
      undefined,
      { contextWindow: 1000000, maxTokens: 8192 },
    );
    expect(fakeAgentState.models[0]).toMatchObject({
      id: "fixture/newer-model",
      contextWindow: 1000000,
      maxTokens: 8192,
    });
  });
  beforeEach(() => {
    fakeAgentState.thinkingLevels = [];
    fakeAgentState.transforms = [];
    fakeAgentState.models = [];
    fakeAgentState.sessionIds = [];
    fakeAgentState.failPrompt = false;
    fakeAgentState.emitAssistantMessage = false;
    fakeAgentState.levelAfterFirstMessage = undefined;
    vi.unstubAllEnvs();
  });

  it("uses medium reasoning for the agent", async () => {
    // Regression for OpenRouter mandatory-reasoning models (#114): forcing
    // thinkingLevel "off" becomes effort "none" and the provider returns 400.
    const levels = await runWithModel("reasoning-model");
    expect(levels).toEqual(["medium"]);
  });

  it("thinks low for the first step only when asked, then at the run's level", async () => {
    fakeAgentState.emitAssistantMessage = true;
    const runtime = new PiAgentRuntime();
    for await (const _event of runtime.run(
      {
        botId: "b",
        threadId: "t",
        runId: "r",
        prompt: "hello",
        instructions: "",
        history: [],
        tools: builtinAgentTools,
        model: { provider: "test", id: "reasoning-model", firstStepThinkingLevel: "low" },
        executeTool: vi.fn(async () => ({ ok: true })),
      },
      {
        operationId: "1",
        traceId: "1",
        spaceId: "w",
        userId: "u",
        signal: new AbortController().signal,
      },
    )) {
      // Exhaust the runtime event stream so the run completes.
    }
    expect(fakeAgentState.thinkingLevels[0]).toBe("low");
    expect(fakeAgentState.levelAfterFirstMessage).toBe("medium");
  });

  it("uses a stable provider session for each bot thread", async () => {
    await runWithModel("plain-model");

    expect(fakeAgentState.sessionIds[0]).toBe("t:b");
  });

  it("honors a per-bot thinking level on reasoning models", async () => {
    const levels = await runWithModel("grok-4.6", "xai", new AbortController().signal, "high");
    expect(levels).toEqual(["high"]);
  });

  it("keeps reasoning off for a plain model", async () => {
    expect(await runWithModel("plain-model")).toEqual(["off"]);
  });

  it("normalizes and runs a configured OpenRouter model absent from the static catalog", async () => {
    vi.stubEnv("PI_DEFAULT_PROVIDER", " openrouter ");
    vi.stubEnv("PI_DEFAULT_MODEL", "  stealth/ox-alpha  ");

    const levels = await runWithModel("  stealth/ox-alpha  ", "openrouter");

    expect(fakeAgentState.models).toHaveLength(1);
    expect(fakeAgentState.models[0]).toMatchObject({
      id: "stealth/ox-alpha",
      provider: "openrouter",
      reasoning: true,
      contextWindow: 16_384,
      // The unknown-model fallback reserves half the window for input, while
      // the output allowance covers both reasoning and the reply.
      maxTokens: 8192,
    });
    // Unknown OpenRouter PI_DEFAULT_MODEL must not force thinking off (#114).
    expect(levels).toEqual(["medium"]);
  });

  it("uses the trimmed configured default for scripted requests", async () => {
    vi.stubEnv("PI_DEFAULT_MODEL", "  stealth/ox-alpha  ");

    await runWithModel("scripted", "scripted");

    expect(fakeAgentState.models[0]?.id).toBe("stealth/ox-alpha");
  });

  it("removes the abort listener when prompting fails", async () => {
    const controller = new AbortController();
    fakeAgentState.abortCalls = 0;
    fakeAgentState.failPrompt = true;

    await expect(runWithModel("plain-model", "test", controller.signal)).rejects.toThrow(
      "prompt failed",
    );

    controller.abort();
    expect(fakeAgentState.abortCalls).toBe(0);
  });
});
