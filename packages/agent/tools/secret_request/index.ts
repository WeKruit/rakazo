import type { ConnectorTool } from "@rakazo/adapter-kit";
import { SecretHttpRequest } from "@rakazo/contracts";
import { z } from "zod";

export const tool: ConnectorTool = {
  name: "secret_request",
  description:
    "Make an authenticated HTTPS request using a saved credential name. The backend injects authentication only at its saved origin. Redirects are rejected; response echoes of the credential are redacted. Use normal request URLs and bodies without secret placeholders.",
  inputSchema: z.toJSONSchema(SecretHttpRequest, { io: "input" }),
};
