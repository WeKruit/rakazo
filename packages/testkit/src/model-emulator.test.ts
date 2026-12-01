import type { AgentRuntimeEvent } from "@rakazo/adapter-kit";
import { PiCompletionRuntime } from "@rakazo/adapters";
import { afterEach, describe, expect, it } from "vitest";
import { startModelEmulator } from "./model-emulator.js";

const servers: Array<Awaited<ReturnType<typeof startModelEmulator>>> = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close()));
});

async function post(server: Awaited<ReturnType<typeof startModelEmulator>>, overrides = {}) {
  return fetch(`${server.baseUrl}/chat/completions`, {
    method: "POST",
    headers: { authorization: "Bearer local", "content-type": "application/json" },
    body: JSON.stringify({
      model: server.model.id,
      stream: true,
      messages: [{ role: "user", content: "fixture" }],
      ...overrides,
    }),
  });
}

describe("model HTTP emulator contract", () => {
  it("fails locally when a request assertion fails, even if the caller ignores the HTTP error", async () => {
    const server = await startModelEmulator({
      steps: [
        {
          expect(request) {
            expect(request.messages.at(-1)?.content).toBe("required task");
          },
          response: { type: "text", text: "must not be returned" },
        },
      ],
    });
    servers.push(server);
    const response = await post(server);
    expect(response.status).toBe(400);
    expect(await response.text()).not.toContain("must not be returned");
    expect(() => server.assertComplete()).toThrow(/required task/);
  });

  it("rejects incomplete scenarios and unexpected extra model requests", async () => {
    const server = await startModelEmulator({
      steps: [{ expect() {}, response: { type: "text", text: "fixture" } }],
    });
    servers.push(server);
    expect(() => server.assertComplete()).toThrow(/Not all model fixture steps/);
    expect((await post(server)).status).toBe(200);
    server.assertComplete();
    expect((await post(server)).status).toBe(400);
    expect(() => server.assertComplete()).toThrow(/Unexpected model request 2/);
  });

  it("rejects a request routed to the wrong model", async () => {
    const server = await startModelEmulator({ steps: [] });
    servers.push(server);
    expect((await post(server, { model: "wrong-model" })).status).toBe(400);
    expect(() => server.assertComplete()).toThrow(/Model routing changed/);
  });

  it("requires argument fragments to faithfully represent the scripted tool arguments", async () => {
    const server = await startModelEmulator({
      steps: [
        {
          expect() {},
          response: {
            type: "tool",
            id: "bad-fragments",
            name: "write_file",
            arguments: { path: "file" },
            argumentChunks: ["{}"],
          },
        },
      ],
    });
    servers.push(server);
    expect((await post(server)).status).toBe(400);
    expect(() => server.assertComplete()).toThrow();
  });
});

describe("one-shot model call", () => {
  const request = (model: Awaited<ReturnType<typeof startModelEmulator>>["model"]) => ({
    botId: "bot",
    threadId: "thread",
    runId: "run",
    prompt: "Is this send safe?",
    instructions: "Answer in JSON.",
    history: [],
    tools: [],
    model,
  });
  const collect = async (events: AsyncIterable<AgentRuntimeEvent>) => {
    const out: AgentRuntimeEvent[] = [];
    for await (const event of events) out.push(event);
    return out;
  };

  it("sends the instructions and prompt with no tools, then reports usage and the reply", async () => {
    const server = await startModelEmulator({
      steps: [
        {
          usage: { prompt_tokens: 12, completion_tokens: 3, total_tokens: 15 },
          expect(request) {
            expect(request.tools ?? []).toEqual([]);
            expect(request.messages.map((message) => message.role)).toEqual(["system", "user"]);
            expect(request.messages[1]?.content).toBe("Is this send safe?");
          },
          response: { type: "text", text: '{"decision":"allow"}' },
        },
      ],
    });
    servers.push(server);
    const events = await collect(new PiCompletionRuntime().run(request(server.model)));
    server.assertComplete();
    const usage = events.find((event) => event.type === "usage");
    expect(usage).toMatchObject({ inputTokens: 12, outputTokens: 3 });
    expect(usage).toMatchObject({ inputTokens: 12, outputTokens: 3 });
    expect(usage && "accounted" in usage).toBe(false);
    expect(usage && "costUsd" in usage && usage.costUsd).toBeGreaterThan(0);
    expect(events.at(-1)).toEqual({ type: "done", text: '{"decision":"allow"}' });
  });

  it("ends failed when the provider refuses the call", async () => {
    const server = await startModelEmulator({
      steps: [{ expect() {}, response: { type: "error", status: 400, message: "bad request" } }],
    });
    servers.push(server);
    const events = await collect(new PiCompletionRuntime().run(request(server.model)));
    expect(events.at(-1)).toEqual({ type: "done", failed: true });
  });
});
