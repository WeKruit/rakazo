import type { AskOption, AskRequestedSchema } from "@rakazo/contracts";
import { containsSecret, redactSecrets } from "@rakazo/core";
import { notifyRun, publishMessage } from "../runtime/run-projection.js";
import type { BuiltinOperation, BuiltinServices } from "./builtin/services.js";

// The ask card writer, moved from executor.ts (`showAsk` in `openRunTurn`): the card is written
// while the call pauses, and its answer replaces the call's placeholder result (session-host.ts
// `cardAnswerPrompt`; Claude Code AskUserQuestion).

type AskAction = { id: string; label: string; description?: string };

/** A card's choices from ask_user options, in order; a description stays with its label. */
export function askActions(options: readonly AskOption[]): AskAction[] {
  return options.map((option, index) => ({
    id: `choice-${index + 1}`,
    label: option.label,
    ...(option.description ? { description: option.description } : {}),
  }));
}

/**
 * Options as {label, description?}: a bare string is its label, and an over-long option keeps its
 * start instead of failing the card (80-character labels).
 */
export function shortAskOptions(raw: unknown): unknown {
  if (!Array.isArray(raw)) return raw;
  const short = (value: unknown, max: number) => {
    const text = String(value).trim();
    return text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text;
  };
  return raw.map((option) =>
    option && typeof option === "object" && "label" in option
      ? {
          label: short((option as { label: unknown }).label, 80),
          ...((option as { description?: unknown }).description === undefined
            ? {}
            : { description: short((option as { description: unknown }).description, 160) }),
        }
      : { label: short(option, 80) },
  );
}

function redactedActions(actions: readonly AskAction[], values: Parameters<typeof redactSecrets>[1]) {
  return actions.map((action) => ({
    id: action.id,
    label: redactSecrets(action.label, values),
    ...(action.description ? { description: redactSecrets(action.description, values) } : {}),
  }));
}

export interface AskCard {
  toolCallId?: string;
  text: string;
  suggestedReply?: string;
  actions?: AskAction[];
  multiple?: boolean;
  requestedSchema?: AskRequestedSchema;
}

/** Optional display data only. Never put a prediction in the offered actions or checkpoint. */
export function questionDraft(card: AskCard, secrets: string[]): { suggestedReply?: string } {
  const text = card.suggestedReply?.trim();
  if (
    !text ||
    text.length > 200 ||
    card.multiple ||
    card.requestedSchema ||
    !card.actions?.length ||
    containsSecret(text, secrets)
  ) return {};
  return { suggestedReply: text };
}

/** The placeholder session-host.ts looks for: the card's answer takes its place. */
export const ASK_PLACEHOLDER = "Waiting for the user's answer.";

/** A takeover's placeholder: the hand-back's outcome takes its place. */
export const TAKEOVER_PLACEHOLDER = "Takeover requested.";

/** Writes the ask card on the run and tells the person; false when the run could not pause. */
export async function showAskCard(
  services: BuiltinServices,
  env: BuiltinOperation,
  card: AskCard,
): Promise<boolean> {
  const { deps } = services;
  const { run, bot, thread, secrets, computer } = env;
  // Schema keys and enum values are identities: reject secrets rather than redact them.
  if (card.requestedSchema && containsSecret(JSON.stringify(card.requestedSchema), secrets.values))
    throw new Error("Ask form contains protected input");
  const safeText = redactSecrets(card.text, secrets.values);
  const safeActions = card.actions && redactedActions(card.actions, secrets.values);
  await computer.flush();
  const paused = await deps.events.pauseRunForInput({
    spaceId: run.spaceId,
    threadId: run.threadId,
    botId: run.botId,
    runId: run.id,
    blocks: [
      {
        kind: "ask",
        ...(card.toolCallId ? { toolCallId: card.toolCallId } : {}),
        text: safeText,
        status: "pending",
        actions: safeActions,
        ...questionDraft(card, secrets.values),
        ...(card.multiple && safeActions?.length ? { multiple: true } : {}),
        requestedSchema: card.requestedSchema,
      },
    ],
    // Keep unredacted labels on the run for resume; message blocks stay redacted.
    offeredActions: card.actions,
  });
  if (!paused) return false;
  await notifyRun(deps, run, {
    kind: "help",
    title: `${bot.name} needs an answer`,
    body: safeText,
    botId: bot.id,
    threadId: thread.id,
  });
  return true;
}

/**
 * Posts a question the agent does not wait for (ask_user keepWorking): no run pauses, the card
 * stays open until answered, and a press or a typed message reaches the agent as the person's
 * message (closed-asks.ts). LangGraph and Claude Code keep a pending question as state rather
 * than words; rounds AQ-BF lost or restated questions written only in a reply.
 */
export async function postHeldOpenQuestion(
  services: BuiltinServices,
  env: BuiltinOperation,
  card: AskCard & { actions: AskAction[] },
): Promise<string | undefined> {
  const { deps } = services;
  const { run, bot, thread, secrets } = env;
  const safeText = redactSecrets(card.text, secrets.values);
  const message = await publishMessage(deps, run, "bot", [
    {
      kind: "ask",
      ...(card.toolCallId ? { toolCallId: card.toolCallId } : {}),
      text: safeText,
      status: "pending",
      heldOpen: true,
      actions: redactedActions(card.actions, secrets.values),
      ...questionDraft(card, secrets.values),
      ...(card.multiple ? { multiple: true } : {}),
    },
  ]);
  if (!message) return;
  await notifyRun(deps, run, {
    kind: "help",
    title: `${bot.name} needs an answer`,
    body: safeText,
    botId: bot.id,
    threadId: thread.id,
  });
  return message.id;
}
