import type { ConnectorTool } from "@rakazo/adapter-kit";

export const tool: ConnectorTool = {
  name: "archive_bot",
  description:
    "Archive a bot this bot created. Archiving stops its work and routines, hides it from the active list, and preserves its conversation, memory, and files for the user to restore or delete later. confirm_name must exactly match its name. This cannot archive you, bots the user created, or bots another bot created.",
  inputSchema: {
    type: "object",
    properties: {
      confirm_name: { type: "string", description: "Exact current name of the bot to archive." },
      bot_id: {
        type: "string",
        description:
          "Optional bot id. If omitted, the unique bot this bot created with confirm_name is archived.",
      },
    },
    required: ["confirm_name"],
  },
};
