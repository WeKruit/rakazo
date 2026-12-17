/**
 * Requirements the recruiters made for every role of a kind (#2346: a client's current employees
 * stay out of that client's role). The role-definition skill states them, and the acceptance judge
 * reads this same list, so a role that holds one and calls it the recruiters' standing rule is
 * judged against the rule the product actually carries. The product saves it as the role opens
 * (gap board S21: when the role saved it itself, it was missed 1 time in 3). No imports: the
 * harness loads this file.
 */
export const RECRUITING_STANDING_REQUIREMENTS: readonly string[] = [
  "a role opened for a named client starts with the must-have \"Not currently working at <client>\", saved by the product as the role opens; it stays unless the recruiter lifts it for this role",
];

/** The must-have a role opened for a named client starts with (the standing rule above). */
export function standingClientRequirement(client: string) {
  return `Not currently working at ${client}`;
}
