import type { ConnectorTool } from "@rakazo/adapter-kit";

export const tool: ConnectorTool = {
  name: "recruiting_account_spending",
  description:
    "Read the current recruiter's account-wide monthly spending cap, amount used, remaining balance and UTC reset for an account billing question. A null monthly record means the monthly cap does not apply. A role search has its own request ledger in Results.",
  inputSchema: { type: "object", properties: {}, additionalProperties: false },
  readOnly: true,
};
