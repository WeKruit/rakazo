import type { TransactionalEmailProvider } from "@rakazo/adapter-kit";
import type { ReplyLanguage } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import { reconcileLongSearchNotices } from "@rakazo/domain/search";
import { recruiterScreenLanguage } from "../../recruiter-language.js";

const DONE_EMAIL: Record<
  ReplyLanguage,
  {
    subject: (role: string | undefined) => string;
    text: (role: string | undefined, added: number | null) => string;
    open: (link: string) => string;
  }
> = {
  en: {
    subject: (role) => (role ? `${role}: the search finished` : "Your search finished"),
    text: (role, added) =>
      [
        role ? `Kruit finished the search for ${role}.` : "Kruit finished your search.",
        added === null
          ? ""
          : added === 1
            ? "1 new person is in Results."
            : `${added} new people are in Results.`,
      ]
        .filter(Boolean)
        .join(" "),
    open: (link) => `Open it: ${link}`,
  },
  zh: {
    subject: (role) => (role ? `${role}：人选找好了` : "人选找好了"),
    text: (role, added) =>
      [
        role ? `Kruit 已为「${role}」找完人选。` : "Kruit 已找完人选。",
        added === null ? "" : `结果里新增 ${added} 人。`,
      ]
        .filter(Boolean)
        .join(""),
    open: (link) => `打开查看：${link}`,
  },
};

export async function reconcileLongSearchEmails(deps: {
  prisma: PrismaClient;
  email?: TransactionalEmailProvider;
  webOrigin?: string;
  now: Date;
  batchSize: number;
}) {
  const { email } = deps;
  if (!email) return;
  return reconcileLongSearchNotices(deps, async (owner, threadId, roleId, added) => {
    const [user, thread] = await Promise.all([
      deps.prisma.user.findUnique({
        where: { id: owner.userId },
        select: { email: true, emailVerified: true },
      }),
      deps.prisma.thread.findUnique({
        where: { id: threadId, activeRecruitingRoleId: roleId ?? null },
        select: {
          group: { select: { id: true } },
          activeRecruitingRole: { select: { title: true } },
        },
      }),
    ]);
    if (!thread) return { failed: "the role changed before the notification" };
    if (!user?.emailVerified || !user.email) return { failed: "the recruiter has no verified email" };
    const language =
      (await recruiterScreenLanguage(deps.prisma, owner).catch(() => undefined)) ?? "en";
    const copy = DONE_EMAIL[language];
    const title = thread?.activeRecruitingRole?.title?.trim() || undefined;
    const link =
      deps.webOrigin && thread?.group
        ? new URL(`/app/g/${thread.group.id}`, deps.webOrigin).href
        : "";
    await email.send({
      to: user.email,
      subject: copy.subject(title),
      text: [copy.text(title, added), link ? copy.open(link) : ""].filter(Boolean).join("\n\n"),
    });
    return { sent: new Date().toISOString() };
  });
}
