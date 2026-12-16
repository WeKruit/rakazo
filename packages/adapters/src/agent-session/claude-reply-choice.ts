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
        "Your final reply to the recruiter, shown exactly as written; write it here and not also as text. Exactly NO_RESPONSE posts nothing.",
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
