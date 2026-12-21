import type { PrismaClient } from "@rakazo/db";

type RoleReader = Pick<PrismaClient, "recruitingRole">;
type Owner = { spaceId: string; userId: string };
type RoleLink = { kind: "role_link"; groupId: string; title: string };

async function linksByRole(prisma: RoleReader, owner: Owner, roleIds: readonly string[]) {
  const links = new Map<string, RoleLink>();
  if (!roleIds.length) return links;
  const roles = await prisma.recruitingRole.findMany({
    where: { id: { in: [...new Set(roleIds)] }, spaceId: owner.spaceId, userId: owner.userId },
    select: { id: true, title: true, sourceThread: { select: { groupId: true } } },
  });
  for (const role of roles) {
    const groupId = role.sourceThread.groupId;
    if (groupId) links.set(role.id, { kind: "role_link", groupId, title: role.title });
  }
  return links;
}

/** Cards for the recruiter's own conversations, in the order requested. */
export async function roleLinkBlocks(prisma: RoleReader, owner: Owner, roleIds: readonly string[]) {
  const links = await linksByRole(prisma, owner, roleIds);
  return roleIds.flatMap((id) => links.get(id) ?? []);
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
  prisma: RoleReader,
  owner: Owner,
  items: readonly {
    roleId: string;
    candidateKey: string;
    name: string;
    tab: keyof typeof PERSON_VIEWS;
  }[],
) {
  const byRole = await linksByRole(prisma, owner, items.map((item) => item.roleId));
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
  prisma: RoleReader,
  owner: Owner,
  items: readonly { roleId: string; page: keyof typeof ROLE_PAGE_VIEWS }[],
) {
  const byRole = await linksByRole(prisma, owner, items.map((item) => item.roleId));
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
