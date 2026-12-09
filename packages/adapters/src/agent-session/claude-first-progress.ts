/**
 * The recruiting driver posts only the agent's final answer, so a turn that takes several tool
 * steps showed nothing for 15–20 s. When the agent takes a second step on a recruiter's message
 * (a one-step answer arrives within seconds anyway), the product shows one plain line saying what
 * kind of work is under way, the way chat products show live activity before the answer (user
 * decision 2026-12-06). Built from the tool's name only, in the screen language like the rest of
 * the UI.
 */
type Kind = "search" | "role" | "roles" | "mail" | "calendar" | "opening" | "reading" | "working";

const LINES: Record<Kind, { en: string; zh: string }> = {
  search: { en: "Starting the search…", zh: "正在开始搜索…" },
  role: { en: "Looking into this role…", zh: "正在查看这个岗位…" },
  // Kruit's main chat reads the account's roles, and there may be none yet (nightly 12-09).
  roles: { en: "Checking your roles…", zh: "正在查看你的岗位…" },
  mail: { en: "Checking the emails…", zh: "正在查看邮件…" },
  calendar: { en: "Checking the calendar…", zh: "正在查看日历…" },
  opening: { en: "Opening the role…", zh: "正在打开岗位…" },
  reading: { en: "Reading what you sent…", zh: "正在阅读你发来的内容…" },
  working: { en: "Working on it…", zh: "正在处理…" },
};

/** Steps that already show the recruiter something of their own. */
const SELF_VISIBLE = new Set(["ask_user", "message_user", "request_connection"]);

function kindOf(tool: string): Kind {
  if (tool.startsWith("people_search__") || tool === "recruiting_research") return "search";
  if (tool.startsWith("mail__") || tool === "read_send_receipts") return "mail";
  if (tool === "recruiting_scheduling" || tool.startsWith("schedule_") || tool === "convert_interview_time")
    return "calendar";
  // Passing work between Kruit and a role is internal (ref-17 reviewer: "internal jargon").
  if (tool === "new_role" || tool === "open_recruiting_chat" || tool === "restore_role") return "opening";
  if (tool === "artifact_read" || tool === "read_file" || tool === "web_fetch" || tool === "list_files")
    return "reading";
  if (tool.startsWith("recruiting_")) return "role";
  return "working";
}

/** Whether a step already shows the recruiter something of its own (a card or a note). */
export const showsItself = (toolName: string) => SELF_VISIBLE.has(toolName.replace(/^mcp__[a-z0-9-]+__/, ""));

/**
 * Whether a step hands the recruiter's request to a role. Its answer comes from the role later, so
 * the line shows at once instead of waiting for a second step (round G 12-09: the role link came
 * 9–12 s after a new request, behind the opening review).
 */
export const handsOff = (toolName: string) =>
  kindOf(toolName.replace(/^mcp__[a-z0-9-]+__/, "")) === "opening";

/** The line for a step, or null when the step shows the recruiter something itself. */
export function firstProgressLine(
  toolName: string,
  language: "zh" | "en" | undefined,
  inRole = true,
): string | null {
  const tool = toolName.replace(/^mcp__[a-z0-9-]+__/, "");
  if (SELF_VISIBLE.has(tool)) return null;
  const kind = kindOf(tool);
  return LINES[kind === "role" && !inRole ? "roles" : kind][language === "zh" ? "zh" : "en"];
}
