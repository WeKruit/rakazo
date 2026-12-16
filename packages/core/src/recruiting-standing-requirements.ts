/**
 * Requirements the recruiters made for every role of a kind (#2346: a client's current employees
 * stay out of that client's role). The role-definition skill states them, and the acceptance judge
 * reads this same list, so a role that saves one and calls it the recruiters' standing rule is
 * judged against the rule the product actually carries. No imports: the harness loads this file.
 */
export const RECRUITING_STANDING_REQUIREMENTS: readonly string[] = [
  "when the role is for a named client, save not currently working at that client as a hard requirement, citing that standing rule, unless the recruiter lifts it for this role",
];
