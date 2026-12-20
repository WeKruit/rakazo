/** Keep the latest decision readable when its card is taller than the conversation pane. */
export function transcriptLandingOffset(element: HTMLElement): number {
  const bottom = Math.max(0, element.scrollHeight - element.clientHeight);
  const rows = element.querySelectorAll<HTMLElement>("[data-message-id]");
  const latest = rows[rows.length - 1];
  const decision = latest?.hasAttribute("data-awaiting-answer") && latest.querySelector("fieldset");
  if (!decision) return bottom;
  const bounds = decision.getBoundingClientRect();
  if (bounds.height === 0) return bottom;
  const top = element.scrollTop + bounds.top - element.getBoundingClientRect().top;
  return Math.max(0, Math.min(bottom, top));
}

export function transcriptIsNearEnd(
  element: Pick<HTMLElement, "scrollHeight" | "scrollTop" | "clientHeight">,
): boolean {
  return element.scrollHeight - element.scrollTop - element.clientHeight < 80;
}

export function transcriptCanSnapAfterFrame(
  element: Pick<HTMLElement, "scrollTop"> | null,
  queuedElement: Pick<HTMLElement, "scrollTop">,
  queuedScrollTop: number,
): boolean {
  return element === queuedElement && queuedElement.scrollTop === queuedScrollTop;
}

export function transcriptMovedDown(previousScrollTop: number | null, scrollTop: number): boolean {
  return previousScrollTop !== null && scrollTop >= previousScrollTop;
}
