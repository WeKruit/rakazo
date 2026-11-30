import type { PrismaClient } from "@rakazo/db";
import { INSTANTLY_MCP_ENDPOINT } from "@rakazo/core";

type Owner = { userId: string; spaceId: string };
type Source = { id: string; slug: string; endpoint: string | null; secretId: string | null };

/** Read authorization for the platform mailbox starts at operator assignment. Writing mail
 * still verifies the provider sender and claims the mailbox by the existing native send path. */
export async function receivingMailboxes(prisma: PrismaClient, owner: Owner, source: Source) {
  const registered = await prisma.recruitingSendingMailbox.findMany({
    where: { ...owner, mcpServerId: source.id },
    select: { email: true },
  });
  const assigned =
    source.slug === "instantly" && source.endpoint === INSTANTLY_MCP_ENDPOINT && !source.secretId
      ? await prisma.sendingMailboxAssignment.findMany({
          where: { userId: owner.userId },
          select: { email: true },
        })
      : [];
  return [...new Set([...registered, ...assigned].map((s) => s.email.trim().toLowerCase()))];
}
