import type { ConnectorTool } from "@rakazo/adapter-kit";
import { RecruitingShortlistAgentInputSchema } from "@rakazo/contracts";
import { z } from "zod";

export const tool: ConnectorTool = {
  name: "recruiting_shortlist",
  description:
    "Add people to or remove them from the role's shortlist: pass candidateKeys (one person or any set; each one's current revision is read for you) and shortlisted. Use roleId and expectedRoleRevision from this run's immutable current-role context; read recruiting_role only when that context is missing or stale. Find each person with a bounded recruiting_candidates list using query for their saved name or profile URL, and preserve ambiguity. candidateKey with expectedRevision is only for one person whose full list row (with its revision) you read in this turn; a brief row has no revision, and a prior turn's revision is never reused. This records this bot's saved review action, not a new qualification judgment, CRM stage or outreach. Preserve provider output and other candidates. Reuse the original receipt after an unknown outcome; do not invent candidate identities or bypass native approval and permission policy.",
  inputSchema: z.toJSONSchema(RecruitingShortlistAgentInputSchema, { io: "input" }),
  readOnly: false,
};
