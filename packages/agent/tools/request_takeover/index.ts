import type { ConnectorTool } from "@rakazo/adapter-kit";

export const tool: ConnectorTool = {
  name: "request_takeover",
  description:
    "Ask the user to take over the computer screen for passwords, 2FA, CAPTCHA, payment, passkeys, or other protected input. Never ask the user to paste protected values in chat.",
  inputSchema: {
    type: "object",
    properties: { reason: { type: "string" } },
    required: ["reason"],
  },
};
