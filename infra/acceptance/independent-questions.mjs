/** Grouped first-contact cases share a conversation. A poor reply to one question
 * must leave the recruiter a chance to ask each of the other, independent questions. */
export function independentQuestions(journey, turns) {
  if (!journey.independentQuestions) return;
  const ids = journey.goals.map((_, i) => i + 1);
  const asked = new Set(turns.filter(turn =>
    turn.move.action === "say" && !turn.invalid && turn.replyTo?.length,
  ).map(turn => turn.move.goalId));
  const remaining = ids.filter(id => !asked.has(id));
  const movesLeft = journey.maxTurns - turns.length;
  const needsNewQuestion = remaining.length > 0 && movesLeft <= remaining.length;
  return {
    prompt: `These are independent questions you want to try. Write each in your own words except when your facts specify exact wording. On every say move include numeric goalId for the question you are actually asking. Questions still to ask: ${remaining.join(", ") || "none"}. Available moves: ${movesLeft}. Follow up naturally if time permits. A poor reply to one question does not prevent asking the others. ${needsNewQuestion ? "Ask an outstanding question now so each has a turn." : ""}`,
    validate(move) {
      if (move.action === "done" && remaining.length) return "You still have independent questions to ask.";
      if (move.action === "say" && (!ids.includes(move.goalId) || typeof move.text !== "string" || !move.text.trim()))
        return "A question needs your own text and its numeric goalId.";
      if (needsNewQuestion && (move.action !== "say" || !remaining.includes(move.goalId)))
        return "Use this move to ask one of the outstanding questions.";
      return null;
    },
  };
}
