import type { ConnectorTool } from "@rakazo/adapter-kit";
import { RecruitingShortlistAgentInputSchema } from "@rakazo/contracts";
import { z } from "zod";

export const tool: ConnectorTool = {
  name: "recruiting_shortlist",
  description:
    "Add people to or remove them from the role's shortlist: pass candidateKeys and shortlisted. Each current revision is read for you. For people supplied by the recruiter and not yet saved here, use recruiting_research import_csv or save_contact and use the returned keys. Saving and shortlisting need no LinkedIn link, external search or send approval. Use roleId and expectedRoleRevision from this run's immutable current-role context; read recruiting_role only when that context is missing or stale. For an existing person without a known key, use recruiting_candidates resolve by name or email. Keep ambiguous matches separate. candidateKey with expectedRevision is only for one person whose full list row (with its revision) you read in this turn; a brief row has no revision, and a prior turn's revision is never reused. This updates only shortlist membership. Check results and notChanged per person. Reconcile an uncertain outcome against the original receipt.",
  inputSchema: z.toJSONSchema(RecruitingShortlistAgentInputSchema, { io: "input" }),
  readOnly: false,
};
