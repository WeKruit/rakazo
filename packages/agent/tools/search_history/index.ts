import type { ConnectorTool } from "@rakazo/adapter-kit";

export const tool: ConnectorTool = {
  name: "search_history",
  description:
    'Search literal keywords in earlier messages in this chat; every query word must match the same message. For an earlier discussion, check the visible conversation first and search when the evidence is missing or uncertain, also for earlier attachments the user refers to before asking for them again. For paraphrased recollection, start with one distinctive project or topic keyword. Returns at most five matches, newest first. When nextSearch is present, call search_history with those arguments to continue. Coverage applies only to the requested literal query and range; an empty narrower query does not exhaust an unfinished broader query. Use read_history to check surrounding messages and corrections. When several projects match and none is chosen, ask which. Historical snapshots are navigation aids, not facts or approvals. scope:"mine" instead searches this user\'s other conversations in this Space (their other bots and group chats, never other people\'s), returning the conversation title, a short snippet, messageId plus threadId, and a link that opens that conversation at that message; follow one with read_history using both. When you tell the user about a past moment you found this way, cite it as a markdown link with that exact link, e.g. [Data Scientist team, Oct 29](link), never a made-up path. When no message has every word, it returns the closest messages ranked by shared words (match:"some_words_ranked"), or, when none share a word, by meaning (match:"meaning_ranked"); read them before trusting a match. Every result carries answerability (found, partial or none) and, when not found, missingEvidence: when it is none, say the history does not show it instead of guessing. For a question about a time ("last week", "in October", "what did we decide before the brief"), pass after and before so only that window is searched. Saved memory lags and is an index, not the source: search here before saying you do not know or do not remember, and read the original before relying on an exact number, date, quote or decision from memory or a summary.',
  inputSchema: {
    type: "object",
    properties: {
      query: { type: "string", minLength: 1, maxLength: 500 },
      scope: {
        type: "string",
        enum: ["conversation", "mine"],
        description:
          "conversation (default): this chat only. mine: this user's other conversations.",
      },
      beforeMessageId: {
        type: "string",
        description: 'Pagination cursor from scope:"mine" results; keep before unchanged.',
      },
      before: {
        type: "string",
        description: "Exclusive ISO date upper bound; date-only values mean UTC midnight.",
      },
      after: {
        type: "string",
        description: "Inclusive ISO date lower bound; date-only values mean UTC midnight.",
      },
      beforeSeq: {
        type: "integer",
        minimum: 0,
        description: "Pagination cursor from search results.",
      },
      limit: { type: "integer", minimum: 1, maximum: 5 },
    },
    required: ["query"],
  },
};
