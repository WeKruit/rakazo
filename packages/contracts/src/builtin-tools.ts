import * as z from "zod";

/** Built-in tool names a bot may disable. Kept aligned with the adapter tool list. */
export const BUILTIN_TOOL_NAMES = [
  "computer_observe",
  "computer_act",
  "browser_navigate",
  "browser_snapshot",
  "browser_act",
  "list_files",
  "read_file",
  "artifact_read",
  "write_file",
  "attach_file",
  "shell",
  "open_path",
  "launch_app",
  "request_takeover",
  "ask_user",
  "create_poll",
  "vote_poll",
  "request_connection",
  "message_user",
  "request_secret",
  "list_secrets",
  "secret_request",
  "forget_secret",
  "allow_computer_site",
  "render_plot",
  "render_view",
  "canvas_write",
  "canvas_read",
  "add_mcp_server",
  "memory",
  "recruiting_account_spending",
  "recruiting_sending_address",
  "recruiting_role",
  "recruiting_personal_skills",
  "recruiting_candidates",
  "recruiting_export_people",
  "recruiting_shortlist",
  "recruiting_research",
  "recruiting_crm_target",
  "recruiting_crm_import",
  "recruiting_scheduling",
  "recruiting_feedback",
  "recruiting_reminders",
  "recruiting_notes",
  "recruiting_profiles",
  "web_search",
  "wait_for_work",
  "web_fetch",
  "cloud_agent_launch",
  "cloud_agent_status",
  "cloud_agent_reply",
  "cloud_agent_cancel",
  "search_history",
  "read_history",
  "task_catalog",
  "scratchpad",
  "board_tickets",
  "ticket_get",
  "ticket_create",
  "ticket_update",
  "ticket_comment",
  "schedule_create",
  "schedule_list",
  "schedule_update",
  "schedule_cancel",
  "standing_choices",
  "end_call",
  "create_space",
  "spawn_bot",
  "update_bot",
  "archive_bot",
  "delegate_work",
  "stop_work",
] as const;

export const BuiltinToolNameSchema = z.enum(BUILTIN_TOOL_NAMES);
export type BuiltinToolName = z.infer<typeof BuiltinToolNameSchema>;

const builtinToolNameSet: ReadonlySet<string> = new Set(BUILTIN_TOOL_NAMES);

export function isBuiltinToolName(name: string): name is BuiltinToolName {
  return builtinToolNameSet.has(name);
}

/**
 * Tools merged into one, by the name an owner's saved "disabled" list may still hold: turning
 * any of them off turned that work off, so it keeps the one tool that does it now off.
 */
const MERGED_BUILTIN_TOOLS: Readonly<Record<string, BuiltinToolName>> = {
  remember: "memory",
  read_memory: "memory",
  save_shared_memory: "memory",
  save_group_memory: "memory",
  save_memory: "memory",
  forget_memory: "memory",
  scratchpad_list: "scratchpad",
  scratchpad_add: "scratchpad",
  scratchpad_update: "scratchpad",
  scratchpad_complete: "scratchpad",
  scratchpad_remove: "scratchpad",
};

/** A saved tool name as a current built-in, or undefined for one that no longer exists. */
export function currentBuiltinToolName(name: string): BuiltinToolName | undefined {
  const trimmed = name.trim();
  return isBuiltinToolName(trimmed) ? trimmed : MERGED_BUILTIN_TOOLS[trimmed];
}

export function disabledBuiltinToolSet(names: readonly string[] | undefined): Set<string> {
  const disabled = new Set<string>();
  if (!names) return disabled;
  for (const raw of names) {
    const name = currentBuiltinToolName(raw);
    if (name) disabled.add(name);
  }
  return disabled;
}

export const DisabledBuiltinToolsSchema = z
  .array(z.string().trim().min(1).max(64))
  .max(BUILTIN_TOOL_NAMES.length)
  .superRefine((names, ctx) => {
    names.forEach((name, index) => {
      if (!isBuiltinToolName(name)) {
        ctx.addIssue({
          code: "custom",
          message: `Unknown built-in tool: ${name}`,
          path: [index],
        });
      }
    });
  })
  .transform((names) => [...new Set(names)]);

export const ArtifactJsonStringPathSchema = z
  .array(z.union([z.string(), z.number().int().nonnegative()]))
  .readonly();

/** Read one persisted version or exact JSON string; offsets count Unicode code points. */
export const ArtifactReadInputSchema = z
  .object({
    artifactId: z.string().min(1),
    jsonPath: ArtifactJsonStringPathSchema.optional(),
    offset: z.number().int().min(0).default(0),
    limit: z.number().int().min(1).max(16000).default(8000),
    /** For a text/csv artifact: return parsed header and rows instead of text pages. */
    csv: z.boolean().optional(),
  })
  .strict();
