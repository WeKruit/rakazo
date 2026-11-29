import assert from "node:assert/strict";
import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type { AgentRunRequest } from "@rakazo/adapter-kit";

/** Distinctive system-prompt phrases of Pi turn compaction and executor history compaction. */
/** The start of the prompt a newly created bot answers on its own (apps/api router BOT_INTRO_PROMPT). */
const INTRO_PROMPT = "You were just created.";
const COMPACTION_PROMPTS = [
  "context summarization assistant",
  "Produce a complete replacement summary",
];

export interface ModelEmulatorRequest {
  model: string;
  stream: boolean;
  messages: Array<{
    role: string;
    content?: unknown;
    tool_call_id?: string;
    tool_calls?: Array<{ id: string; type: string; function: { name: string; arguments: string } }>;
  }>;
  tools?: Array<{ type: string; function: { name: string; parameters: unknown } }>;
}

export type ModelEmulatorResponse =
  | { type: "text"; text: string }
  | {
      type: "tool";
      id: string;
      name: string;
      arguments: Record<string, unknown>;
      /** Synthetic assistant prose emitted alongside a tool call; never real model traces. */
      assistantText?: string;
      /** Concatenation must equal the JSON arguments. Each fragment is a separate SSE delta. */
      argumentChunks?: string[];
    }
  | { type: "error"; status: number; message: string }
  | { type: "disconnect"; text?: string }
  | { type: "hold"; text?: string; onOpen?: () => void; onClose?: () => void };

export interface ModelEmulatorStep {
  /** Synthetic endpoint usage, including explicit zero and omitted breakdown fields. */
  usage?: {
    prompt_tokens: number;
    completion_tokens: number;
    total_tokens: number;
    prompt_tokens_details?: { cached_tokens?: number };
    completion_tokens_details?: { reasoning_tokens?: number };
    cost?: number;
  };
  /** Assertions run before the response; failures also make assertComplete fail. */
  expect: (request: ModelEmulatorRequest) => void | Promise<void>;
  response: ModelEmulatorResponse | ((request: ModelEmulatorRequest) => ModelEmulatorResponse);
}

/**
 * A loopback-only model protocol fixture. Pi itself and its HTTP/SSE transport
 * stay real. This tests execution, not whether a model can choose these actions.
 * Always call assertComplete: a runtime can consume a provider failure without
 * propagating the original fixture assertion.
 */
export async function startModelEmulator(options: {
  steps: ModelEmulatorStep[];
  modelId?: string;
  apiKey?: string;
  /**
   * Answers compaction requests (Pi's native turn compaction and the executor's
   * background history compaction) with this summary without consuming a step, for
   * fixtures about the turn itself. Omit it to assert compaction as steps.
   */
  compactionSummary?: string;
  /**
   * Answers the turn a newly created bot takes on its own (the product's intro prompt) with this
   * text without consuming a step. Omit it to assert that turn as a step.
   */
  introReply?: string;
}) {
  const modelId = options.modelId ?? "offline-fixture";
  const requests: ModelEmulatorRequest[] = [];
  const compactions: ModelEmulatorRequest[] = [];
  const intros: ModelEmulatorRequest[] = [];
  const failures: Error[] = [];
  let stepIndex = 0;
  const server = createServer((request, response) => {
    void (async () => {
      assert.equal(request.method, "POST", "Expected a model POST request");
      assert.equal(request.url, "/v1/chat/completions", "Unexpected model endpoint");
      assert.equal(request.headers.authorization, `Bearer ${options.apiKey ?? "local"}`);
      const chunks: Buffer[] = [];
      let bytes = 0;
      for await (const chunk of request) {
        bytes += Buffer.byteLength(chunk);
        assert.ok(bytes <= 2 * 1024 * 1024, "Model fixture request exceeds 2 MiB");
        chunks.push(Buffer.from(chunk));
      }
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as ModelEmulatorRequest;
      requests.push(body);
      assert.equal(body.model, modelId, "Model routing changed");
      assert.equal(body.stream, true, "Expected streaming model request");
      assert.ok(Array.isArray(body.messages), "Expected model messages");
      const compaction =
        options.compactionSummary !== undefined &&
        body.messages.some(
          (message) =>
            message.role === "system" &&
            COMPACTION_PROMPTS.some((prompt) => String(message.content).includes(prompt)),
        );
      if (compaction) compactions.push(body);
      const intro =
        options.introReply !== undefined &&
        // Only the intro turn itself; later turns carry it in their history.
        body.messages
          .filter((message) => message.role === "user")
          .slice(-2)
          .some((message) => JSON.stringify(message.content).includes(INTRO_PROMPT)) &&
        !body.messages.some((message) => message.role === "assistant");
      if (intro) intros.push(body);
      const step: ModelEmulatorStep | undefined = compaction
        ? { expect() {}, response: { type: "text", text: options.compactionSummary! } }
        : intro
          ? { expect() {}, response: { type: "text", text: options.introReply! } }
          : options.steps[stepIndex++];
      assert.ok(step, `Unexpected model request ${stepIndex}`);
      await step.expect(body);
      const reply = typeof step.response === "function" ? step.response(body) : step.response;
      if (reply.type === "error") {
        response.writeHead(reply.status, { "content-type": "application/json" });
        response.end(JSON.stringify({ error: { message: reply.message, type: "fixture_error" } }));
        return;
      }
      if (reply.type === "tool" && reply.argumentChunks) {
        assert.equal(reply.argumentChunks.join(""), JSON.stringify(reply.arguments));
      }
      response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
      response.flushHeaders();
      const emit = (delta: unknown, finishReason: string | null = null) => {
        response.write(
          `data: ${JSON.stringify({
            id: `fixture-${stepIndex}`,
            object: "chat.completion.chunk",
            created: 0,
            model: modelId,
            choices: [{ index: 0, delta, finish_reason: finishReason }],
          })}\n\n`,
        );
      };
      const emitUsage = () => {
        if (step.usage)
          response.write(
            `data: ${JSON.stringify({ id: `fixture-${stepIndex}`, choices: [], usage: step.usage })}\n\n`,
          );
      };
      emit({ role: "assistant" });
      if (reply.type === "tool") {
        if (reply.assistantText) emit({ content: reply.assistantText });
        emit({
          tool_calls: [
            {
              index: 0,
              id: reply.id,
              type: "function",
              function: { name: reply.name, arguments: "" },
            },
          ],
        });
        for (const fragment of reply.argumentChunks ?? [JSON.stringify(reply.arguments)]) {
          emit({ tool_calls: [{ index: 0, function: { arguments: fragment } }] });
        }
        emit({}, "tool_calls");
      } else {
        if (reply.text) emit({ content: reply.text });
        if (reply.type === "hold") {
          emitUsage();
          response.once("close", () => reply.onClose?.());
          reply.onOpen?.();
          return;
        }
        if (reply.type === "disconnect") {
          emitUsage();
          // Flush the partial SSE stream, then close without a terminal chunk.
          await new Promise<void>((resolve) => response.write(": disconnect\n\n", () => resolve()));
          response.destroy();
          return;
        }
        emit({}, "stop");
      }
      emitUsage();
      response.end("data: [DONE]\n\n");
    })().catch((error: unknown) => {
      failures.push(error instanceof Error ? error : new Error(String(error)));
      failResponse(response);
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
  const model: AgentRunRequest["model"] = {
    provider: "openai-compatible",
    id: modelId,
    baseUrl,
    ...(options.apiKey ? { apiKey: options.apiKey } : {}),
  };
  return {
    baseUrl,
    model,
    /** The `models/connect` input that points an account at this emulator. */
    connection: {
      provider: model.provider,
      modelId,
      baseUrl,
      apiKey: options.apiKey ?? "local",
      contextWindow: 160_000,
      maxTokens: 4096,
    },
    requests,
    compactions,
    intros,
    assertComplete() {
      if (failures.length)
        throw new AggregateError(failures, failures.map((error) => error.message).join("\n"));
      assert.equal(stepIndex, options.steps.length, "Not all model fixture steps were consumed");
    },
    async close() {
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
        server.closeAllConnections();
      });
    },
  };
}

function failResponse(response: ServerResponse) {
  if (response.headersSent) response.destroy();
  else {
    response.writeHead(400, { "content-type": "application/json" });
    // Assertion details are retained locally; do not inject them into the agent conversation.
    response.end(
      JSON.stringify({
        error: { message: "Model fixture request mismatch", type: "fixture_error" },
      }),
    );
  }
}
