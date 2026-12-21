import { randomUUID } from "node:crypto";

export type JourneyBlock =
  | { type: "text"; text: string }
  | { type: "tool_use"; name: string; id: string; input: Record<string, unknown> };

export type JourneyFrame = {
  role: string;
  content:
    | string
    | {
        type: string;
        tool_use_id?: string;
        is_error?: boolean;
        text?: string;
        content?: unknown;
      }[];
};

/**
 * The end-of-turn reply `claude-reply-choice.ts` reads from a StructuredOutput call:
 * message, choices, answered, superseded.
 */
export function structuredReply(message: string): JourneyBlock {
  return {
    type: "tool_use",
    id: `toolu_reply_${randomUUID()}`,
    name: "StructuredOutput",
    input: { message, choices: [], answered: [], superseded: [] },
  };
}

/** A loopback Anthropic Messages response. Claude's regular SDK owns input and tool dispatch. */
export function journeyModelResponse(model: string, stream: boolean, reply: JourneyBlock | JourneyBlock[]) {
  const blocks = Array.isArray(reply) ? reply : [reply];
  const message = {
    id: `msg_${randomUUID()}`,
    type: "message",
    role: "assistant",
    model,
    stop_sequence: null,
    usage: { input_tokens: 12, output_tokens: 8 },
  };
  const usingTool = blocks.some((block) => block.type === "tool_use");
  const stop_reason = usingTool ? "tool_use" : "end_turn";
  if (!stream) return Response.json({ ...message, content: blocks, stop_reason });
  const frame = (type: string, data: object) =>
    `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`;
  return new Response(
    [
      frame("message_start", { message: { ...message, content: [], stop_reason: null } }),
      ...blocks.flatMap((block, index) => [
        frame("content_block_start", {
          index,
          content_block: block.type === "tool_use" ? { ...block, input: {} } : { type: "text", text: "" },
        }),
        frame("content_block_delta", {
          index,
          delta: block.type === "tool_use"
            ? { type: "input_json_delta", partial_json: JSON.stringify(block.input) }
            : { type: "text_delta", text: block.text },
        }),
        frame("content_block_stop", { index }),
      ]),
      frame("message_delta", {
        delta: { stop_reason, stop_sequence: null },
        usage: { output_tokens: 8 },
      }),
      frame("message_stop", {}),
    ].join(""),
    { headers: { "content-type": "text/event-stream" } },
  );
}
