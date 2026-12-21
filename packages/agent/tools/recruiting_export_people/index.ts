import type { ConnectorTool } from "@rakazo/adapter-kit";
import { RecruitingExportPeopleInputSchema } from "@rakazo/contracts";
import { z } from "zod";

export const tool: ConnectorTool = {
  name: "recruiting_export_people",
  description:
    "Export people as a CSV file posted in chat, the Contacts page's Export: a role's people (roleId), named people (personKeys from a contacts read) or the page's filters (query, contacted, replied). Returns the row count and if it was cut off. forClient with roleId (candidateKeys, or \"counted\": everyone the request counts): the client hand-off file instead.",
  inputSchema: z.toJSONSchema(RecruitingExportPeopleInputSchema, { io: "input" }),
  readOnly: true,
};
