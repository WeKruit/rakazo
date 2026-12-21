import type { ConnectorTool } from "@rakazo/adapter-kit";
import { RecruitingShortlistAgentInputSchema } from "@rakazo/contracts";
import { z } from "zod";

export const tool: ConnectorTool = {
  name: "recruiting_shortlist",
  description:
    "Add people to or remove them from the role's shortlist: one person (candidateKey with its expectedRevision) or any set at once (candidateKeys; each one's current state is read for you). Use roleId and expectedRoleRevision from this run's immutable current-role context; read recruiting_role only when that context is missing or stale. Resolve the selected candidate with a bounded recruiting_candidates list using query for its saved name or profile URL; preserve ambiguity and use its current candidateKey and revision as expectedRevision, plus shortlisted. Never reuse a prior turn's candidate revision. This records this bot's saved review action, not a new qualification judgment, CRM stage or outreach. Preserve provider output and other candidates. Reuse the original receipt after an unknown outcome; do not invent candidate identities or bypass native approval and permission policy.",
  inputSchema: z.toJSONSchema(RecruitingShortlistAgentInputSchema, { io: "input" }),
  readOnly: false,
};
