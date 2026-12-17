import type { OtherRoleReferent, PrismaClient, RoleReferent } from "@rakazo/db";

/** Instantly writes that change what a role's campaign sends: they belong to that role's own conversation. */
const ROLE_CAMPAIGN_WRITES = new Set([
  "native_instantly_activate_campaign",
  "native_instantly_pause_campaign",
  "native_instantly_ensure_role_campaign",
  "native_instantly_change_role_emails",
  "native_instantly_send_test_email",
  "native_instantly_email_interview_guests",
  "native_instantly_update_role_draft",
  "native_instantly_clone_role_draft",
  "native_instantly_add_leads",
  "native_instantly_add_shortlist_leads",
]);

/** The saved role a campaign write is for, by its role_id or the role its campaign is bound to. */
async function campaignRole(
  prisma: Pick<PrismaClient, "recruitingRoleCampaign" | "recruitingRole">,
  actor: { spaceId: string; userId: string },
  call: { toolName: string; args: Record<string, unknown> },
): Promise<{ id: string; title: string } | null> {
  if (!ROLE_CAMPAIGN_WRITES.has(call.toolName)) return null;
  let roleId = typeof call.args.role_id === "string" ? call.args.role_id : undefined;
  const campaignId = typeof call.args.campaign_id === "string" ? call.args.campaign_id : undefined;
  if (!roleId && campaignId) {
    const binding = await prisma.recruitingRoleCampaign.findFirst({
      where: { spaceId: actor.spaceId, campaignId },
      select: { roleId: true },
    });
    roleId = binding?.roleId ?? undefined;
  }
  if (!roleId) return null;
  const role = await prisma.recruitingRole.findFirst({
    where: { id: roleId, spaceId: actor.spaceId, userId: actor.userId },
    select: { id: true, title: true },
  });
  return role;
}

/**
 * A role's conversation changes only its own role's campaigns. Simulated 11-20 (stop-after-approve):
 * 「全停掉」 in one role's conversation also paused two other roles' campaigns.
 */
export async function otherRoleWriteRefusal(
  prisma: Pick<PrismaClient, "recruitingRoleCampaign" | "recruitingRole">,
  actor: { spaceId: string; userId: string },
  activeRoleId: string,
  call: { toolName: string; args: Record<string, unknown> },
): Promise<string | undefined> {
  const role = await campaignRole(prisma, actor, call);
  if (!role || role.id === activeRoleId) return undefined;
  return `Not done: that campaign belongs to another role, "${role.title}". This conversation changes only its own role's emails.`;
}

/**
 * What the account-wide chat's hand-off tells a role's team: the recruiter's newest words exactly as
 * written, and the saved people and round they refer to. Kruit adds no words of its own.
 */
export function delegatedRequestMessage(
  words: string,
  people: readonly RoleReferent[],
  round?: number,
  files: readonly string[] = [],
  /** The recruiter's earlier messages that belong to the request, oldest first, as written. */
  earlier: readonly string[] = [],
  /** People they refer to who are saved in another of the recruiter's roles. */
  elsewhere: readonly OtherRoleReferent[] = [],
): string {
  const named = people.map((person) =>
    [person.name?.trim() || person.candidateKey, person.linkedinUrl].filter(Boolean).join(", "),
  );
  const moved = elsewhere.map((person) =>
    `${[person.name?.trim() || person.candidateKey, person.email, person.linkedinUrl].filter(Boolean).join(", ")} (saved in ${person.roleTitle})`,
  );
  const refers = [
    ...(named.length ? [`People they refer to: ${named.join("; ")}.`] : []),
    ...(moved.length ? [`People they refer to from their other roles: ${moved.join("; ")}.`] : []),
    ...(round ? [`Round they refer to: round ${round}.`] : []),
    ...(files.length ? [`Files the recruiter attached: ${files.join(", ")}.`] : []),
  ];
  return [
    ...(earlier.length
      ? [
          `Earlier, the recruiter wrote, word for word:\n${earlier.map((text) => `"${text}"`).join("\n\n")}`,
        ]
      : []),
    `${earlier.length ? "Then the" : "The"} recruiter wrote, word for word:\n"${words}"`,
    ...refers,
  ].join("\n\n");
}

/**
 * The recruiter's newest words in a conversation, as they wrote them: their latest message, the
 * words a request from Kruit's conversation carried, or their latest answer to a card there,
 * whichever came last. Read from the records (who wrote it,
 * when), never from what the words say. Play s165 11-27: a turn-down came as the answer to a
 * card in the run that opened the role, so the lead's hand-off quoted the opening "找10人" as
 * the request and the team searched for ten more.
 */
export async function newestRecruiterWords(
  prisma: Pick<PrismaClient, "message">,
  threadId: string,
): Promise<string> {
  return (await newestRecruiterMessage(prisma, threadId))?.text ?? "";
}

/** The same newest words with the message that holds them (a card's answer: the card's message). */
export async function newestRecruiterMessage(
  prisma: Pick<PrismaClient, "message">,
  threadId: string,
): Promise<{ messageId: string; text: string } | undefined> {
  const recent = await prisma.message.findMany({
    where: { threadId },
    orderBy: { seq: "desc" },
    take: 30,
    select: { id: true, role: true, blocks: true, createdAt: true, updatedAt: true },
  });
  let newest: { at: number; messageId: string; text: string } | undefined;
  const consider = (message: { id: string }, at: Date, text: string | undefined) => {
    const words = text?.trim();
    if (words && (!newest || at.getTime() > newest.at))
      newest = { at: at.getTime(), messageId: message.id, text: words };
  };
  for (const message of recent) {
    const blocks = Array.isArray(message.blocks)
      ? (message.blocks as Array<Record<string, unknown>>)
      : [];
    if (message.role === "user")
      consider(
        message,
        message.createdAt,
        blocks
          .map((block) =>
            block?.kind === "text" && typeof block.text === "string"
              ? block.text
              : // A request handed over from Kruit's conversation carries the recruiter's words.
                block?.kind === "bot_message_received" && typeof block.recruiterWords === "string"
                ? block.recruiterWords
                : "",
          )
          .filter(Boolean)
          .join("\n"),
      );
    else
      for (const block of blocks)
        if (
          block?.kind === "ask" &&
          block.status === "answered" &&
          typeof block.answer === "string"
        )
          consider(message, message.updatedAt, block.answer);
  }
  return newest && { messageId: newest.messageId, text: newest.text };
}
