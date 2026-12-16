// Every recruiting turn ends with a structured reply (Agent SDK structured outputs,
// https://code.claude.com/docs/en/agent-sdk/structured-outputs): its final message and the choice its
// reply leaves for the recruiter, or null. The product shows a stated choice as the same held-open
// question card ask_user keepWorking posts, so a next step that waits on the recruiter is always a
// card and never only words in the reply (prod 12-14 to 12-16: 7 of 11 such questions were text).

/** The schema passed as `outputFormat`; the SDK validates it and re-prompts on a mismatch. */
export const REPLY_CHOICE_SCHEMA = {
  type: "object",
  properties: {
    message: {
      type: "string",
      description:
        "Your final reply to the recruiter, the same words as the closing text you wrote, if any; exactly NO_RESPONSE posts nothing.",
    },
    choice: {
      description:
        "The question your reply leaves for the recruiter to choose or confirm, shown as a card with these options under your reply; null when no next step waits on them or ask_user already asked it. Its question and options stay out of the reply text.",
      anyOf: [
        { type: "null" },
        {
          type: "object",
          properties: {
            question: { type: "string", minLength: 1 },
            options: {
              type: "array",
              minItems: 2,
              maxItems: 4,
              items: {
                type: "object",
                properties: {
                  label: { type: "string", minLength: 1 },
                  description: { type: "string" },
                },
                required: ["label"],
                additionalProperties: false,
              },
            },
            multiple: { type: "boolean" },
          },
          required: ["question", "options"],
          additionalProperties: false,
        },
      ],
    },
  },
  required: ["message", "choice"],
  additionalProperties: false,
} as const;

export interface ReplyChoice {
  question: string;
  options: { label: string; description?: string }[];
  multiple?: boolean;
}

/** The final reply a turn's structured output carries, when it carries one. */
export function replyMessage(output: unknown): string | undefined {
  if (!output || typeof output !== "object") return undefined;
  const message = (output as { message?: unknown }).message;
  return typeof message === "string" ? message : undefined;
}

/** The choice a turn's structured output states, when it states one the card can show. */
export function replyChoice(output: unknown): ReplyChoice | undefined {
  if (!output || typeof output !== "object") return undefined;
  const choice = (output as { choice?: unknown }).choice;
  if (!choice || typeof choice !== "object") return undefined;
  const { question, options, multiple } = choice as Record<string, unknown>;
  if (typeof question !== "string" || !question.trim() || !Array.isArray(options)) return undefined;
  const valid = options.flatMap((option) => {
    if (!option || typeof option !== "object") return [];
    const { label, description } = option as Record<string, unknown>;
    if (typeof label !== "string" || !label.trim()) return [];
    return [{ label, ...(typeof description === "string" && description.trim() ? { description } : {}) }];
  });
  if (valid.length < 2) return undefined;
  return { question, options: valid.slice(0, 4), ...(multiple === true ? { multiple: true } : {}) };
}

/**
 * The turn-end check that the reply's choice field matches its words (Agent SDK hooks, Stop with
 * `decision: "block"`: https://code.claude.com/docs/en/agent-sdk/hooks). The deployment's yes/no
 * judge reads the reply; code reads only its probability (P9). Prod 12-16: a choice still came as
 * text after the structured reply shipped, so the field alone does not make it a card.
 */
export const CHOICE_IN_TEXT_QUESTION =
  "This is an assistant's final reply to a recruiter. Does it leave a next step that waits on the recruiter's choice or yes, such as a closing question about which to do first or whether to go ahead, or a list of options to pick from? A reply that only reports results, or asks for a fact that has no fixed options, is no.";

/** The fact the Stop hook returns when the judge finds a choice in the reply's words alone. */
export function choiceInTextFact(replyShown: boolean): string {
  return (
    "Your reply's words leave the recruiter a choice or a yes, and its choice is null." +
    (replyShown ? " The reply text is already shown to the recruiter." : "")
  );
}

/** At or above this probability the reply's words leave a choice. */
export const CHOICE_IN_TEXT_THRESHOLD = 0.5;
