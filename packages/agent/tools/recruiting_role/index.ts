import type { ConnectorTool } from "@rakazo/adapter-kit";
import { RECRUITING_ROLE_TOOL_DESCRIPTION } from "@rakazo/adapters/modules/recruiting/roles/role-tool";
import { RecruitingRoleAgentInputSchema } from "@rakazo/contracts";
import { z } from "zod";

export const tool: ConnectorTool = {
  name: "recruiting_role",
  description: RECRUITING_ROLE_TOOL_DESCRIPTION,
  inputSchema: z.toJSONSchema(RecruitingRoleAgentInputSchema, { io: "input", reused: "ref" }),
};
