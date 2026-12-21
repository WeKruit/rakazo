import { createHash } from "node:crypto";
import { inboxMessagePath } from "@rakazo/contracts";
import { isAutomationRunTrigger } from "@rakazo/core";
import { mcpObject } from "@rakazo/core/node/approval-effect-key";
import { publishMessage } from "../../runtime/run-projection.js";
import { isUniqueViolation } from "../builtin/define.js";
import type { ToolCall } from "../../../tools/_kit/contract.js";
import { loadTurn, turnLanguage, type RecruitingToolDeps } from "./turn.js";

/** Show only the one original the agent explicitly selected in the recruiter's foreground turn. */
export async function showGmailOriginal(
  deps: RecruitingToolDeps,
  call: ToolCall,
  id: string,
  result: unknown,
) {
  const source = mcpObject(result);
  if (source?.id !== id || typeof source.inboxUrl !== "string") return null;
  const turn = await loadTurn(deps, call);
  const inboxOwner = turn.accountWide ? turn.thread.id : turn.thread.activeRecruitingRoleId;
  if (!inboxOwner || !turn.turnMessage || isAutomationRunTrigger(turn.run.trigger))
    return null;
  const key = URL.parse(source.inboxUrl, "https://app.invalid")?.searchParams.get("mailThread");
  if (!key || source.inboxUrl !== inboxMessagePath(inboxOwner, key, id)) return null;
  const zh = (await turnLanguage(deps, turn)) === "zh";
  const sender =
    typeof source.sender === "string"
      ? source.sender.replace(/\s+/g, " ").trim()
      : "";
  const when = typeof source.date === "string" ? Date.parse(source.date) : NaN;
  const subject =
    typeof source.subject === "string"
      ? source.subject.replace(/\s+/g, " ").trim()
      : "";
  const title = [
    sender
      ? zh
        ? `打开来自 ${sender} 的邮件`
        : `Open email from ${sender}`
      : zh
        ? "打开原邮件"
        : "Open original email",
    Number.isFinite(when)
      ? new Date(when).toISOString().slice(0, 19).replace("T", " ") + " UTC"
      : subject,
  ]
    .filter(Boolean)
    .join(" · ");
  const markdownTitle = title.replace(/[\\`*_{}\[\]<>~&]/g, "\\$&");
  const nonce = `gmail-original:${turn.run.id}:${createHash("sha256").update(source.inboxUrl).digest("hex")}`;
  const body = typeof source.plaintextBody === "string" && !source.partial ? source.plaintextBody : "";
  try {
    const posted = await publishMessage(
      deps,
      turn.run,
      "bot",
      [
        { kind: "text", text: `[${markdownTitle}](${source.inboxUrl})` },
        ...(body ? [{ kind: "card" as const, lines: [{ k: zh ? "邮件原文" : "Original email", v: body }] }] : []),
      ],
      undefined,
      nonce,
    );
    if (!posted) return null;
  } catch (error) {
    if (!isUniqueViolation(error)) throw error;
    const posted = await deps.prisma.message.findFirst({
      where: {
        threadId: turn.thread.id,
        runId: turn.run.id,
        botId: turn.run.botId,
        role: "bot",
        clientNonce: nonce,
      },
      select: { id: true },
    });
    if (!posted) throw error;
  }
  return { inboxUrl: source.inboxUrl, messageId: id, label: title };
}
