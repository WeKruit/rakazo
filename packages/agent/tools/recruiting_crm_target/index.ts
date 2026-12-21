import type { ConnectorTool } from "@rakazo/adapter-kit";
import { RecruitingCrmTargetToolInputSchema } from "@rakazo/contracts";
import { z } from "zod";

export const tool: ConnectorTool = {
  name: "recruiting_crm_target",
  description:
    "Read or connect the exact CRM destination for the selected native role. Read with operation read and roleId. To connect, first call the assigned CRM get_crm_role tool, then supply operation bind, roleId, expectedRoleRevision, expectedBindingEffectId (null initially), and that real crmRoleReadEffectId. Connecting the verified destination is internal record keeping and does not require human approval by default. Never guess a CRM role from its name, reuse another account's read, or change tool permissions. Keep the returned bindingEffectId for candidate imports.",
  inputSchema: z.toJSONSchema(RecruitingCrmTargetToolInputSchema, { io: "input" }),
};
