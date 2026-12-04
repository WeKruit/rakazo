import type { SDKMessage, SDKResultSuccess } from "@anthropic-ai/claude-agent-sdk";

/** A background specialist can wake another model turn after its caller's first result. */
export async function* settledSpecialistResults(
  messages: AsyncIterable<SDKMessage>,
): AsyncGenerator<SDKMessage> {
  let delegated = false;
  let latest: SDKResultSuccess | undefined;
  const inputs = new Set<string>();
  for await (const message of messages) {
    if (
      message.type === "assistant" &&
      !message.parent_tool_use_id &&
      message.message.content.some((b) => b.type === "tool_use" && b.name === "Agent")
    )
      delegated = true;

    if (delegated && message.type === "result") {
      if (message.subtype === "success" && !message.is_error && !message.deferred_tool_use) {
        for (const id of message.user_message_uuids ?? []) inputs.add(id);
        if (message.user_message_uuid) inputs.add(message.user_message_uuid);
        latest = message;
        continue;
      }
      delegated = false;
      inputs.clear();
      latest = undefined;
    }
    if (
      latest &&
      message.type === "system" &&
      message.subtype === "session_state_changed" &&
      message.state === "idle"
    ) {
      // The CLI emits idle after draining its background-agent loop. The last result
      // carries cumulative usage, while each intervening turn acknowledges its own inputs.
      yield { ...latest, user_message_uuids: [...inputs] };
      delegated = false;
      inputs.clear();
      latest = undefined;
    }
    yield message;
  }
}
