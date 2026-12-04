import type { PrismaClient } from "@rakazo/db";

export type DeploymentOwnerHarness = {
  prisma: Pick<PrismaClient, "deploymentSettings" | "user">;
};

/**
 * Building bots, spaces, servers, secrets and computers is the deployment owner's
 * (apps/api `requireDeploymentOwner`), and a deployment has one owner. A fixture account that
 * builds its own bots is handed the owner's seat, as an operator moves ownership; the route guard
 * itself is unchanged, and the previous holder becomes an ordinary account.
 */
export async function makeDeploymentOwner(
  harness: DeploymentOwnerHarness,
  email: string,
): Promise<string> {
  const user = await harness.prisma.user.findFirstOrThrow({
    where: { email: { equals: email, mode: "insensitive" } },
    select: { id: true },
  });
  await harness.prisma.deploymentSettings.update({
    where: { id: "default" },
    data: { ownerUserId: user.id },
  });
  return user.id;
}
