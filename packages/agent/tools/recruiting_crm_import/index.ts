import type { ConnectorTool } from "@rakazo/adapter-kit";
import { RecruitingCrmImportInputSchema } from "@rakazo/contracts";
import { z } from "zod";

export const tool: ConnectorTool = {
  name: "recruiting_crm_import",
  description:
    "Import one exact saved candidate discovery to the role's verified CRM target. Supply roleId, candidateKey, bindingEffectId, sourceEffectId and rowIndex from native candidate/source records. The backend derives professional facts and provenance; never reconstruct names, contact details or source paths. Save directly without requesting human approval by default, then verify the native receipt. Reuse that source reference for inspection/replay, never replace an unknown outcome with a new source or effect. Missing name or LinkedIn remains unresolved. This saves supplied facts and role membership, not qualification, campaign activation or outbound email.",
  inputSchema: z.toJSONSchema(RecruitingCrmImportInputSchema, { io: "input" }),
};
