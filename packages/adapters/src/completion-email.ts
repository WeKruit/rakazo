import type { WorkEstimate } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import { chooseLongSearch } from "./recruiting/search/long-search-notice.js";

/**
 * "Email me when the search finishes", said in chat: the same choice the search's countdown card
 * records (chooseLongSearch), so the card shows the answer and the one long-search mailer sends
 * one email. There is no second record or mailer for the agent.
 */
export const COMPLETION_EMAIL_TOOL = "email_when_done";

export const completionEmailTool = {
  name: COMPLETION_EMAIL_TOOL,
  description:
    "Record the recruiter's answer, given in chat, to being emailed when the people search running in this conversation finishes. It is the same choice as the search card's email option: the card shows it and one email goes to the recruiter's own account address when the search ends. remember true applies the answer to every later long search too. The card offers this itself once a search runs past a minute, so call this only when the recruiter answers or asks in chat. The result is the conversation's current work; work null means no search is running here, so nothing was recorded for this one.",
  inputSchema: {
    type: "object",
    properties: {
      email: { type: "boolean", description: "The recruiter's answer: true for yes." },
      remember: {
        type: "boolean",
        description: "True when the recruiter wants the same for every later long search.",
      },
    },
    required: ["email"],
    additionalProperties: false,
  },
};

export async function recordCompletionEmailChoice(
  prisma: PrismaClient,
  owner: { spaceId: string; userId: string },
  threadId: string,
  args: Record<string, unknown>,
): Promise<{ email: boolean; remember: boolean; work: WorkEstimate | null } | { error: string }> {
  if (typeof args.email !== "boolean") return { error: "email must be true or false." };
  if (args.remember !== undefined && typeof args.remember !== "boolean")
    return { error: "remember must be true or false." };
  const remember = args.remember === true;
  const work = await chooseLongSearch(prisma, owner, threadId, {
    choice: args.email ? "email" : "wait",
    remember,
  });
  return { email: args.email, remember, work };
}
