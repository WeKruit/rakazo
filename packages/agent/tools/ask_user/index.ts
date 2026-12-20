import type { ConnectorTool } from "@rakazo/adapter-kit";
import { AskUserInputJsonSchema } from "@rakazo/contracts";

export const tool: ConnectorTool = {
  name: "ask_user",
  description:
    "Ask the user for a decision. Read supplied facts and saved answers first; ask only the unresolved decision in plain business language, without internal identifiers. Supply options for two to four concise choices, each {label, description?: what picking it means} (the card also takes a typed answer; add no custom-input option; put the choice you recommend first and give your pick with its reason in one sentence of the question; set multiple:true when several options can apply together), or requestedSchema for an MCP form (fields, enums, multi-select). Your turn waits for the answer; with options and keepWorking:true the card is posted, you continue, and the answer arrives later as the user's message. This question only collects information. To request approval for an external action, use the tool that prepares it and opens its native approval. If another role owns the action, hand the request to that role. Collect protected inputs with their native tools.",
  inputSchema: AskUserInputJsonSchema,
};
