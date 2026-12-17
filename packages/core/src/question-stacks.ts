import type { ThreadItem, VoiceChatMessage } from "./voice-chat-groups.js";

/**
 * Questions one turn left open together, shown as one stack the recruiter pages through, one
 * question at a time (Claude Agent SDK AskUserQuestion takes 1-4 questions in one call and the
 * Claude apps show them as pages). Each page stays its own held-open card with its own answer.
 */
export type QuestionStack<T extends VoiceChatMessage = VoiceChatMessage> = {
  kind: "questionStack";
  /** `questions:<first message id>`, stable while later questions join the stack. */
  key: string;
  messages: T[];
};

/** A message that is only one held-open question card of a run. */
function heldOpenQuestion(message: VoiceChatMessage): boolean {
  const [block, ...rest] = message.blocks;
  return Boolean(
    message.role === "bot" &&
      message.runId &&
      !rest.length &&
      block?.kind === "ask" &&
      block.heldOpen,
  );
}

/**
 * Collapses consecutive held-open question cards of the same run into one stack, when there are
 * at least two and one still waits for an answer. Everything else keeps its place.
 */
export function stackQuestions<T extends VoiceChatMessage>(
  items: ThreadItem<T>[],
): (ThreadItem<T> | QuestionStack<T>)[] {
  const out: (ThreadItem<T> | QuestionStack<T>)[] = [];
  let run: T[] = [];
  const flush = () => {
    const waiting = run.some((message) =>
      message.blocks.some((block) => block.kind === "ask" && block.status === "pending"),
    );
    if (run.length >= 2 && waiting)
      out.push({ kind: "questionStack", key: `questions:${run[0]!.id}`, messages: run });
    else for (const message of run) out.push({ kind: "message", message });
    run = [];
  };
  for (const item of items) {
    if (item.kind === "message" && heldOpenQuestion(item.message)) {
      if (run.length && run[0]!.runId !== item.message.runId) flush();
      run.push(item.message);
      continue;
    }
    flush();
    out.push(item);
  }
  flush();
  return out;
}
