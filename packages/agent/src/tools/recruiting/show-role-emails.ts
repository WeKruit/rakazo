import type { MessageBlock } from "@rakazo/contracts";
import { mcpObject } from "@rakazo/core/node/approval-effect-key";
import { publishMessage } from "../../runtime/run-projection.js";
import { isUniqueViolation } from "../builtin/define.js";
import type { ToolCall } from "../../../tools/_kit/contract.js";
import { loadTurn, type RecruitingToolDeps } from "./turn.js";

type SavedStep = { subject?: unknown; body?: unknown; delay_days?: unknown };

/**
 * A role's emails as ensure_role_campaign just saved them, shown in the role's chat with the
 * same mail preview its send cards use, so the recruiter sees what was saved wherever the reply
 * goes next (gate 12-17: a role said it had drafted the first email and two follow-ups while the
 * chat showed none of them). A save that wrote no emails, or a person's own email, shows nothing.
 * Returns the fact the agent reads beside the save's result, or null when nothing was shown.
 */
export async function showSavedRoleEmails(
  deps: RecruitingToolDeps,
  call: ToolCall,
  args: Record<string, unknown>,
  result: unknown,
): Promise<{ emails: number } | null> {
  const steps = Array.isArray(args.steps) ? (args.steps as SavedStep[]) : [];
  if (!steps.length || args.recipients !== undefined) return null;
  const saved = mcpObject(result);
  const outcome = (saved?.result ?? saved) as Record<string, unknown> | undefined;
  const wrote =
    outcome?.stepsSaved === true ||
    outcome?.saved === true ||
    (outcome?.created === true && outcome.adopted !== true);
  if (!wrote) return null;
  const emails = steps.map((step, index) => ({
    subject: typeof step.subject === "string" ? step.subject : "",
    body: typeof step.body === "string" ? step.body : "",
    ...(index && typeof step.delay_days === "number" ? { daysAfter: step.delay_days } : {}),
  }));
  // The recruiter sees the sender's name, never the sending address (2026-12-18).
  const sender =
    typeof outcome?.eaccount === "string"
      ? await deps.prisma.recruitingSendingMailbox.findFirst({
          where: {
            email: { equals: outcome.eaccount, mode: "insensitive" },
            userId: call.scope.userId,
            spaceId: call.scope.spaceId,
          },
          select: { displayName: true },
        })
      : null;
  const from = sender?.displayName.trim() || null;
  const block: MessageBlock = {
    kind: "role_emails",
    ...(from ? { from } : {}),
    emails,
  };
  const turn = await loadTurn(deps, call);
  const nonce = `role-emails:${turn.run.id}:${call.invocationId}`;
  try {
    const posted = await publishMessage(deps, turn.run, "bot", [block], undefined, nonce);
    if (!posted) return null;
  } catch (error) {
    // The same call replayed: its message is already in the chat.
    if (!isUniqueViolation(error)) throw error;
  }
  return { emails: emails.length };
}
