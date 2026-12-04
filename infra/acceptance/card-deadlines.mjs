/**
 * A card waiting for the recruiter never expires (plan step R1): the live check is that every
 * waiting card is on the page with no deadline on it, before and after a reload.
 */
export function assertCardDeadlines(snapshot, renderedDeadlines) {
  const runs = snapshot.activeRuns ?? (snapshot.run ? [snapshot.run] : []);
  const waiting = (snapshot.messages ?? []).filter((message) => {
    const run = runs.find((run) => run.id === message.runId && run.status === "waiting_input");
    return (
      run &&
      (message.blocks ?? []).some(
        (block) =>
          block.kind === "ask" && block.status !== "answered" && block.status !== "expired",
      )
    );
  });
  if (!waiting.length) throw new Error("Card deadline regression needs an unanswered test card");
  if (renderedDeadlines.length) throw new Error("A waiting card shows a deadline");
}
