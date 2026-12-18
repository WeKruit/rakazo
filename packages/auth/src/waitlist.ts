import { emailAllowed } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";

type WaitlistDb = Pick<PrismaClient, "signupWaitlistEntry">;

/**
 * Whether this address may create an account: it is on the signup allowlist, or staff approved
 * it on the waitlist. An empty allowlist (or `*`) admits everyone, so the waitlist is never read.
 */
export async function signupAdmitted(
  prisma: WaitlistDb,
  email: string,
  allowlist: string[],
): Promise<boolean> {
  if (emailAllowed(email, allowlist)) return true;
  const entry = await prisma.signupWaitlistEntry.findUnique({
    where: { email: email.trim().toLowerCase() },
    select: { approvedAt: true },
  });
  return Boolean(entry?.approvedAt);
}

/**
 * Put an address that was refused an account on the waitlist. Joining again keeps the first
 * request time. A failed write is reported, never thrown: the refusal stands either way.
 */
export async function joinSignupWaitlist(
  prisma: WaitlistDb,
  email: string,
  onError?: (error: unknown) => void,
): Promise<void> {
  const normalized = email.trim().toLowerCase();
  if (!normalized) return;
  try {
    await prisma.signupWaitlistEntry.upsert({
      where: { email: normalized },
      create: { email: normalized },
      update: {},
    });
  } catch (error) {
    onError?.(error);
  }
}
