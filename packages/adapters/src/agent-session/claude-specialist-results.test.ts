import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { describe, expect, it } from "vitest";
import { settledSpecialistResults } from "./claude-specialist-results.js";

async function collect(...frames: unknown[]) {
  async function* source() {
    for (const frame of frames) yield frame as SDKMessage;
  }
  const collected = [];
  for await (const frame of settledSpecialistResults(source())) collected.push(frame);
  return collected;
}

const spawn = {
  type: "assistant",
  parent_tool_use_id: null,
  message: { content: [{ type: "tool_use", name: "Agent", id: "first-specialist" }] },
};
const interim = {
  type: "result",
  subtype: "success",
  is_error: false,
  result: "The specialists are working.",
  user_message_uuid: "original",
};
const final = {
  ...interim,
  result: "Riley has not been contacted. No interview has been booked.",
  user_message_uuid: "last",
  user_message_uuids: ["first", "last"],
};
const idle = { type: "system", subtype: "session_state_changed", state: "idle" };

describe("native specialist result delivery", () => {
  it("retains the original human input until the SDK has drained the children's answers", async () => {
    const observed = await collect(spawn, interim, final, idle);
    expect(observed).toEqual([
      spawn,
      { ...final, user_message_uuids: ["original", "first", "last"] },
      idle,
    ]);
  });

  it("immediately returns a deferred approval and does not reuse an earlier intermediate result", async () => {
    const card = { ...interim, deferred_tool_use: { id: "actual-card", name: "send" } };
    expect(await collect(spawn, interim, card, idle)).toEqual([spawn, card, idle]);
  });

  it("preserves ordinary results and a specialist run's terminal error", async () => {
    const error = { type: "result", subtype: "error_max_budget_usd" };
    expect(await collect(interim, spawn, interim, error, idle)).toEqual([
      interim,
      spawn,
      error,
      idle,
    ]);
  });
});
