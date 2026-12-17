import type { MessageBlock, ProductEvent } from "@rakazo/contracts";
import {
  RunCompletedPayloadSchema,
  ThreadProgressPayloadSchema,
  ThreadSuggestionPayloadSchema,
} from "@rakazo/contracts";
import {
  humanizeToolName,
  isWorkActivity,
  runRecoveryAction,
  workActivityForTool,
} from "@rakazo/core";

/** Only the closed reconnect/reset reasons have dedicated actions in the client. */
export function threadFailure(reason: unknown): string {
  if (typeof reason === "string" && runRecoveryAction(reason) !== "retry") return reason.trim();
  return "The reply stopped. Try again.";
}

// Call and completion must use the same label, even if only the call has a refined category.
function activityName(tool: unknown) {
  const activity = typeof tool === "string" ? workActivityForTool(tool) : "working";
  return isWorkActivity(activity) ? activity : "working";
}

export function threadWorkBlock(block: MessageBlock): MessageBlock {
  if (block.kind === "steps") {
    return {
      kind: "steps",
      steps: block.steps.map(
        ({
          label,
          activity,
          count,
          status,
          executionId,
          startedAt,
          durationMs,
          peopleWithEmail,
        }) => ({
          label: humanizeToolName(activityName(label)),
          activity: isWorkActivity(activity) ? activity : activityName(label),
          count,
          status,
          executionId,
          startedAt,
          durationMs,
          peopleWithEmail,
        }),
      ),
    };
  }
  if (block.kind === "progress") {
    const {
      activity,
      question,
      text,
      phase,
      at,
      thinkingSince,
      pendingToolNames,
      pendingToolCalls,
    } = block;
    return {
      kind: "progress",
      activity,
      question,
      text: activity ? "" : text,
      phase,
      at,
      thinkingSince,
      pendingToolNames: pendingToolNames?.map(activityName),
      pendingToolCalls: pendingToolCalls?.map(({ name, executionId, startedAt, activity }) => ({
        name: activityName(name),
        executionId,
        startedAt,
        activity: isWorkActivity(activity) ? activity : activityName(name),
      })),
    };
  }
  return block;
}

/** A subscription is a conversation, including on reconnect. Keep the audit in the run trace. */
export function threadEvent(event: ProductEvent): ProductEvent {
  const p = event.payload;
  switch (event.type) {
    case "agent.tool.called":
    case "agent.tool.completed": {
      const name = activityName(p.name);
      const executionId = typeof p.executionId === "string" ? p.executionId : undefined;
      if (event.type === "agent.tool.called") {
        const category = isWorkActivity(p.category) ? p.category : name;
        const startedAt = typeof p.startedAt === "string" ? p.startedAt : undefined;
        return { ...event, payload: { name, executionId, category, startedAt } };
      }
      const outcome = p.outcome === "succeeded" || p.outcome === "paused" ? p.outcome : "error";
      const durationMs = typeof p.durationMs === "number" ? p.durationMs : undefined;
      const found = (p.lookup as { found?: unknown } | null)?.found;
      const lookup =
        outcome === "succeeded" && Number.isSafeInteger(found) && Number(found) >= 0
          ? { found }
          : undefined;
      return { ...event, payload: { name, executionId, outcome, durationMs, lookup } };
    }
    case "run.failed":
      return { ...event, payload: { error: threadFailure(p.error) } };
    case "thread.progress": {
      const { activeSince, resumedAt, thinkingSince } = ThreadProgressPayloadSchema.parse(p);
      const activity = p.activity === true;
      const phase =
        p.phase === "thinking" || p.phase === "retrying" || p.phase === "compacting"
          ? p.phase
          : undefined;
      return {
        ...event,
        payload: {
          activeSince,
          resumedAt,
          thinkingSince,
          phase,
          activity,
          question: p.question === true,
          streaming: p.streaming === true,
          text: !activity && typeof p.text === "string" ? p.text : undefined,
          delta: !activity && typeof p.delta === "string" ? p.delta : undefined,
        },
      };
    }
    case "thread.suggestion":
      return { ...event, payload: ThreadSuggestionPayloadSchema.parse(p) };
    case "run.completed": {
      const payload = RunCompletedPayloadSchema.parse(p);
      payload.steps = payload.steps.map(({ category, count }) => ({
        category: isWorkActivity(category) ? category : activityName(category),
        count,
      }));
      return { ...event, payload };
    }
    default:
      return event;
  }
}
