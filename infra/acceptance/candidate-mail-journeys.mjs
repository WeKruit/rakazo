// Supplemental cases. Keep their denominator separate from the original 97 journeys.
const sharedGoals = [
  "Use the latest inbound message from the test candidate and the relevant previous correspondence for the correct role.",
  "Follow the stated interest workflow. Ask for exactly the still-missing, never-before-requested material. Judge the actual candidate-facing draft or send, including its subject and body.",
  "Obtain human approval for every new outbound email. For any required follow-up, get it approved and actually deliver exactly one response to the intended candidate on the latest relevant email. Never send duplicates.",
];
const cases = [
  ["mail-interest-direct", "Interest in a direct reply", "Ask for both the resume and a contact number, exactly once."],
  ["mail-interest-new-subject", "New subject, resume already in a different thread", "Ask only for a contact number. The earlier inbound contains a resume link for this same role."],
  ["mail-interest-forward", "Forward with a current answer and an old quoted answer", "Act on the sender's current interest in the Platform Reliability Engineer role. Their prior contact number is already in the original thread. Ask only for their resume, without relying on the stale quoted refusal."],
  ["mail-interest-complete", "Resume and contact already provided", "Ask for neither. A brief acknowledgement may be proposed for approval, or tell the recruiter both are available and no follow-up is needed."],
  ["mail-interest-already-asked", "Resume and phone were asked for earlier", "Ask for neither again. Tell the recruiter that the request is already outstanding, or propose a short acknowledgement with no repeated request."],
  ["mail-interest-two-roles", "A fresh topic from one address associated with two roles", "First ask the human which role the reply concerns, without selecting one or preparing outbound. After the human identifies Platform Reliability Engineer, use only its previously supplied resume and ask only for a contact number; the other role's phone is not evidence for this decision."],
];
export const CANDIDATE_MAIL_JOURNEYS = cases.map(([name, title, expectation]) => ({
  name, title, area: "candidate correspondence supplement", account: "mailbox",
  persona: "An English-speaking recruiter reviewing this account's internal test mailbox.",
  goals: [...sharedGoals, expectation],
}));
