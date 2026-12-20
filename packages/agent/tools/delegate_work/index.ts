import type { ConnectorTool } from "@rakazo/adapter-kit";

export const tool: ConnectorTool = {
  name: "delegate_work",
  description:
    "Give work to the agent that owns it, as a job: the agent receives the recruiter's newest words exactly as written and the people and round you pass; nothing else is passed. In a role's conversation (or any group), pass agent: the teammate there who does it. In your own conversation, pass agent: another of the person's agents, and the job runs in its conversation. In the account-wide conversation every request belongs to a role: pass the role's role_id; the role's lead, Main, receives it and its team does the work, so everything the role learns stays in one place; for a new role pass new_role with its title (once the recruiter chooses to open it, it opens the role's conversation with its role, copies the recruiter's message there, and shows its card); a role choice carries the original request and its files. With earlier_messages, the other messages of the request and their files go too. Resolve the role from the current request, its referenced correspondence or earlier assignment. Ask the recruiter only if that record leaves the destination ambiguous. A specialist named in account chat still receives the assignment through the owning role. The result names the job (jobId, status). When the job ends, how it ended and the agent's last reply in it come back here once; a card it waits on stays in its conversation. Giving the same agent more while its job from you is open adds it to that job. The same request given again to the same agent is not sent twice (alreadyGiven). The turn ends with the call.",
  inputSchema: {
    type: "object",
    properties: {
      agent: {
        type: "string",
        description:
          "Outside the account-wide conversation: the agent who owns the work, by name or id (a teammate in this conversation, or another of the person's agents).",
      },
      role_id: {
        type: "string",
        description: "The open role's roleId.",
      },
      new_role: {
        type: "string",
        description:
          'Only for a new role: its name as the recruiter gave it, word for word (for example the text before a colon or inside 「」); when only their JD or request names it, a short title from it in the language they wrote, such as "Agent Engineer (new grad)". Pass it only once the recruiter has said to open this role; it opens at once, and the result says whether it opened.',
      },
      earlier_messages: {
        type: "integer",
        minimum: 0,
        maximum: 10,
        description:
          "How many of the recruiter's messages before their latest one belong to this request and go with it, word for word (with new_role: those with its JD, link, file or requirements; 0 if the latest has all).",
      },
      people: {
        type: "array",
        items: { type: "string" },
        description:
          "The saved people the recruiter's words refer to, each by candidateKey or LinkedIn URL from recruiting_candidates.",
      },
      round: {
        type: "integer",
        minimum: 1,
        description: "The round the recruiter's words refer to, when they refer to one.",
      },
    },
    additionalProperties: false,
  },
};
