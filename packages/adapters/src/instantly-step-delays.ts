/**
 * Our emails carry each follow-up's wait before it ("3 days after the email before"). The mail
 * service keeps that wait on the step BEFORE it: a step's `delay` is "the delay value before
 * sending the NEXT email" (developer.instantly.ai/api-reference/campaign/create-campaign; help:
 * "the delay configured under Step 1 determines when Step 2 is sent"). Every write and read of
 * step delays goes through these two functions. Stage 12-20: steps saved as [0, 3, 4] sent the
 * second email 1.5 minutes after the first.
 */

/** The provider `delay` of each step, from each step's days after the email before it. */
export function providerDelays(daysBefore: readonly number[]): number[] {
  return daysBefore.map((_, index) => daysBefore[index + 1] ?? 0);
}

/** Each step's days after the email before it (0 for the first), from the provider steps. */
export function daysBeforeSteps(steps: readonly { delay?: unknown }[]): number[] {
  return steps.map((_, index) => {
    const delay = index ? steps[index - 1]?.delay : 0;
    return typeof delay === "number" && Number.isFinite(delay) && delay >= 0 ? delay : 0;
  });
}
