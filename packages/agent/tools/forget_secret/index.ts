import type { ConnectorTool } from "@rakazo/adapter-kit";
import { BotSecretName } from "@rakazo/contracts";
import { z } from "zod";

export const tool: ConnectorTool = {
  name: "forget_secret",
  description:
    "Remove a saved credential for this bot and user, preventing future requests from using it.",
  inputSchema: z.toJSONSchema(z.object({ name: BotSecretName })),
};
