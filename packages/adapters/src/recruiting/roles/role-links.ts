import type { PrismaClient } from "@rakazo/db";

/**
 * The cards that open the named roles' conversations in the side drawer, for this user's own
 * roles only, in the order named. Kruit names the roles its answer is about; the card is the
 * same one a new role or a hand-off shows.
 */
export async function roleLinkBlocks(
  prisma: Pick<PrismaClient, "recruitingRole">,
  owner: { spaceId: string; userId: string },
  roleIds: readonly string[],
): Promise<{ kind: "role_link"; groupId: string; title: string }[]> {
  if (!roleIds.length) return [];
  const roles = await prisma.recruitingRole.findMany({
    where: { id: { in: [...roleIds] }, spaceId: owner.spaceId, userId: owner.userId },
    select: { id: true, title: true, sourceThread: { select: { groupId: true } } },
  });
  return roleIds.flatMap((id) => {
    const role = roles.find((row) => row.id === id);
    const groupId = role?.sourceThread.groupId;
    return role && groupId ? [{ kind: "role_link" as const, groupId, title: role.title }] : [];
  });
}

const PERSON_VIEWS = {
  profile: "contact",
  emails: "thread",
  interview: "interview",
  notes: "notes",
  resume: "resume",
} as const;

/**
 * Cards that open the named people in their role at one tab (profile, emails, interview, notes or
 * résumé), for this user's own roles only. The web drawer restores `<view>.<key>` for a role's
 * person by their saved search key or CRM record, as a shared link does.
 */
export async function personLinkBlocks(
  prisma: Pick<PrismaClient, "recruitingRole">,
  owner: { spaceId: string; userId: string },
  items: readonly {
    roleId: string;
    candidateKey: string;
    name: string;
    tab: keyof typeof PERSON_VIEWS;
  }[],
) {
  const byRole = new Map(
    await Promise.all(
      [...new Set(items.map((item) => item.roleId))].map(
        async (id) => [id, (await roleLinkBlocks(prisma, owner, [id]))[0]] as const,
      ),
    ),
  );
  return items.flatMap((item) => {
    const role = byRole.get(item.roleId);
    if (!role) return [];
    const key = /^(sourced|crm):/.test(item.candidateKey)
      ? item.candidateKey
      : `sourced:${item.candidateKey}`;
    return [
      {
        ...role,
        person: { name: item.name, detail: `${PERSON_VIEWS[item.tab]}.${key}` },
      },
    ];
  });
}

const ROLE_PAGE_VIEWS = {
  chat: undefined,
  candidates: "results",
  brief: "brief",
  sent: "sequence",
  interview: "interview",
} as const;

/**
 * Cards that open the named roles at one of their pages (the role's conversation, candidates,
 * brief, sent emails or interviews), for this user's own roles only, as the role's navigation does.
 */
export async function rolePageBlocks(
  prisma: Pick<PrismaClient, "recruitingRole">,
  owner: { spaceId: string; userId: string },
  items: readonly { roleId: string; page: keyof typeof ROLE_PAGE_VIEWS }[],
) {
  const byRole = new Map(
    await Promise.all(
      [...new Set(items.map((item) => item.roleId))].map(
        async (id) => [id, (await roleLinkBlocks(prisma, owner, [id]))[0]] as const,
      ),
    ),
  );
  return items.flatMap((item) => {
    const role = byRole.get(item.roleId);
    if (!role) return [];
    const view = ROLE_PAGE_VIEWS[item.page];
    return [view ? { ...role, view } : role];
  });
}

/** What each page card opens, as facts the agent can repeat: the role, the page and its link. */
export function rolePagesOpened(
  cards: readonly { groupId: string; title: string; view?: string }[],
  webOrigin?: string,
) {
  return cards.map((card) => {
    const page =
      (Object.keys(ROLE_PAGE_VIEWS) as (keyof typeof ROLE_PAGE_VIEWS)[]).find(
        (key) => ROLE_PAGE_VIEWS[key] === card.view,
      ) ?? "chat";
    const path = `/app/g/${card.groupId}${card.view ? `?view=${card.view}` : ""}`;
    return { role: card.title, page, ...(webOrigin ? { link: new URL(path, webOrigin).href } : {}) };
  });
}
