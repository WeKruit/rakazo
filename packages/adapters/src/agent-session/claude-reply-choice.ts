// Every recruiting turn ends with a structured reply (Agent SDK structured outputs,
// https://code.claude.com/docs/en/agent-sdk/structured-outputs): its final message and the choices
// its reply leaves for the recruiter. The product shows each as the held-open question card
// ask_user keepWorking posts (several page as one stack), so a next step that waits on the
// recruiter is always a card and never only words in the reply (prod 12-14 to 12-16: 7 of 11 such questions were text).

/** The schema passed as `outputFormat`; the SDK validates it and re-prompts on a mismatch. */
export const REPLY_CHOICE_SCHEMA = {
  type: "object",
  properties: {
    message: {
      type: "string",
      description:
        "Your final reply to the recruiter, the same words as the closing text you wrote, if any; exactly NO_RESPONSE posts nothing.",
    },
    choices: {
      description:
        "Each question your reply leaves for the recruiter to choose or confirm, in the order to ask them, shown under your reply as numbered cards they page through; empty when no next step waits on them or ask_user already asked it. Their questions and options stay out of the reply text.",
      type: "array",
      maxItems: 4,
      items: {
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
    },
    answered: {
      description:
        "The ids of the open question cards listed in the run facts that the recruiter's message in this turn answers, including words passed on from the conversation across roles; empty when it answers none of them.",
      type: "array",
      items: { type: "string", minLength: 1 },
    },
    superseded: {
      description:
        "The ids of the open question cards listed in the run facts that no longer need an answer: the recruiter moved past them or settled the question another way. They close; empty when none.",
      type: "array",
      items: { type: "string", minLength: 1 },
    },
  },
  required: ["message", "choices", "answered", "superseded"],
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

/** The open question cards a turn's structured output says the recruiter's message answered. */
export function replyAnswered(output: unknown): string[] {
  if (!output || typeof output !== "object") return [];
  const answered = (output as { answered?: unknown }).answered;
  return Array.isArray(answered)
    ? [...new Set(answered.filter((id): id is string => typeof id === "string" && id.length > 0))]
    : [];
}

/** The open question cards a turn's structured output says no longer need an answer. */
export function replySuperseded(output: unknown): string[] {
  if (!output || typeof output !== "object") return [];
  const superseded = (output as { superseded?: unknown }).superseded;
  return Array.isArray(superseded)
    ? [...new Set(superseded.filter((id): id is string => typeof id === "string" && id.length > 0))]
    : [];
}

/** The choices a turn's structured output states that a card can show, in order. */
export function replyChoices(output: unknown): ReplyChoice[] {
  if (!output || typeof output !== "object") return [];
  const choices = (output as { choices?: unknown }).choices;
  return Array.isArray(choices)
    ? choices.slice(0, 4).flatMap((choice) => cardChoice(choice) ?? [])
    : [];
}

function cardChoice(choice: unknown): ReplyChoice | undefined {
  if (!choice || typeof choice !== "object") return undefined;
  const { question, options, multiple } = choice as Record<string, unknown>;
  if (typeof question !== "string" || !question.trim() || !Array.isArray(options)) return undefined;
  const valid = options.flatMap((option) => {
    if (!option || typeof option !== "object") return [];
    const { label, description } = option as Record<string, unknown>;
    if (typeof label !== "string" || !label.trim()) return [];
    return [
      { label, ...(typeof description === "string" && description.trim() ? { description } : {}) },
    ];
  });
  if (valid.length < 2) return undefined;
  return { question, options: valid.slice(0, 4), ...(multiple === true ? { multiple: true } : {}) };
}

/**
 * The turn-end check that the reply's choices match its words (Agent SDK hooks, Stop with
 * `decision: "block"`: https://code.claude.com/docs/en/agent-sdk/hooks). The deployment's yes/no
 * judge reads the reply; code reads only its probability (P9). Prod 12-16: a choice still came as
 * text after the structured reply shipped, so the field alone does not make it a card.
 */
export const CHOICE_IN_TEXT_QUESTION =
  "This is an assistant's final reply to a recruiter. Does it leave a next step that waits on the recruiter's choice or yes, such as a closing question about which to do first or whether to go ahead, or a list of options to pick from? A reply that only reports results, asks for a fact that has no fixed options, only points to questions already listed in openCards (cards the recruiter can already answer), or reports and says what the recruiter can do whenever they like (for example shortlist the people they want) without asking them anything, is no.";

/** The fact the Stop hook returns when the judge finds a choice in the reply's words alone. */
export function choiceInTextFact(replyShown: boolean): string {
  return (
    "Your reply's words leave the recruiter a choice or a yes, and its choices are empty." +
    (replyShown ? " The reply text is already shown to the recruiter." : "")
  );
}

/** At or above this probability the reply's words leave a choice. */
export const CHOICE_IN_TEXT_THRESHOLD = 0.5;
