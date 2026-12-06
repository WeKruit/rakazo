/**
 * The recruiting driver posts only the agent's final answer, so a turn that takes several tool
 * steps showed nothing for 15–20 s. When the agent takes its first step on a recruiter's message,
 * the product shows one plain line saying what kind of work started, the way chat products show
 * live activity before the answer (user decision 2026-12-06). Built from the tool's name only.
 */
type Kind = "search" | "role" | "mail" | "calendar" | "handoff" | "reading" | "working";

const LINES: Record<Kind, { en: string; zh: string }> = {
  search: { en: "Starting the search…", zh: "正在开始搜索…" },
  role: { en: "Working on the role's records…", zh: "正在处理岗位记录…" },
  mail: { en: "Checking the emails…", zh: "正在查看邮件…" },
  calendar: { en: "Checking the calendar…", zh: "正在查看日程…" },
  handoff: { en: "Passing this to the role…", zh: "正在转给岗位…" },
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
  if (tool === "SendMessage" || tool === "new_role" || tool === "open_recruiting_chat" || tool === "restore_role")
    return "handoff";
  if (tool === "artifact_read" || tool === "read_file" || tool === "web_fetch" || tool === "list_files")
    return "reading";
  if (tool.startsWith("recruiting_")) return "role";
  return "working";
}

/** The line for a first step, or null when the step shows the recruiter something itself. */
export function firstProgressLine(toolName: string, language: "zh" | "en" | undefined): string | null {
  const tool = toolName.replace(/^mcp__[a-z0-9-]+__/, "");
  if (SELF_VISIBLE.has(tool)) return null;
  return LINES[kindOf(tool)][language === "zh" ? "zh" : "en"];
}
