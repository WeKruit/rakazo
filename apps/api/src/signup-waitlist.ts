import type { TransactionalEmailProvider } from "@rakazo/adapter-kit";
import { signupApplication, signupDecision, signupQueueFilter } from "@rakazo/contracts/auth";
import { canReviewSignups, isMessagingEmail, RateWindow } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import type { Hono } from "hono";

const base = "/api/auth/waitlist";
const pageSize = 25;

export function mountSignupWaitlist(
  app: Hono,
  deps: {
    prisma: PrismaClient;
    open: () => Promise<boolean>;
    session: (request: Request) => Promise<string | undefined>;
    webOrigin: string;
    email?: TransactionalEmailProvider;
  },
) {
  const { prisma, webOrigin } = deps;
  const requests = prisma.signupRequest;
  const burst = new RateWindow(60, 60_000);
  const notices = new RateWindow(20, 60_000);
  const origin = new URL(webOrigin).origin;
  const signupUrl = new URL("/sign-up?approved=1", origin).href;
  async function reviewer(request: Request) {
    const id = await deps.session(request);
    if (!id) return null;
    // Re-read the current identity. Neither an owner role nor a stale session is sufficient.
    const user = await prisma.user.findUnique({
      where: { id },
      select: { email: true, emailVerified: true },
    });
    return canReviewSignups(user) ? id : null;
  }
  app.post(base, async (c) => {
    if (c.req.header("origin") !== origin) return c.json({ error: "origin" }, 403);
    if (!burst.take("apply")) return c.json({ error: "busy" }, 429);
    const body = signupApplication.safeParse(await c.req.json().catch(() => null));
    if (!body.success || isMessagingEmail(body.data.email))
      return c.json({ error: "invalid" }, 400);
    if (!(await deps.open())) return c.json({ error: "closed" }, 403);
    // A public retry must neither expose nor overwrite another submission or decision.
    await requests.createMany({ data: [body.data], skipDuplicates: true });
    return c.json({ received: true }, 202);
  });
  app.get(base, async (c) => {
    if (!(await reviewer(c.req.raw))) return c.json({ error: "forbidden" }, 403);
    const query = signupQueueFilter.safeParse(c.req.query());
    if (!query.success) return c.json({ error: "invalid" }, 400);
    const { status, cursor } = query.data;
    const rows = await requests.findMany({
      where: { status },
      take: pageSize + 1,
      ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      select: {
        id: true,
        name: true,
        company: true,
        email: true,
        createdAt: true,
        reviewedAt: true,
        notifiedAt: true,
      },
    });
    const items = rows.slice(0, pageSize);
    return c.json({
      items,
      next: rows.length > pageSize ? items.at(-1)!.id : null,
      canNotify: Boolean(deps.email),
    });
  });
  app.post(`${base}/review`, async (c) => {
    if (c.req.header("origin") !== origin) return c.json({ error: "origin" }, 403);
    const reviewerId = await reviewer(c.req.raw);
    if (!reviewerId) return c.json({ error: "forbidden" }, 403);
    const decision = signupDecision.safeParse(await c.req.json().catch(() => null));
    if (!decision.success) return c.json({ error: "invalid" }, 400);
    const { id, action } = decision.data;
    if (action !== "declined" && !(await deps.open())) return c.json({ error: "closed" }, 403);
    if (action !== "notify") {
      const changed = await requests.updateMany({
        where: { id, status: "pending" },
        data: { status: action, reviewedAt: new Date(), reviewerId },
      });
      return changed.count ? c.json({ ok: true }) : c.json({ error: "reviewed" }, 409);
    }
    // Only an explicit staff click can send a fixed transactional notice to the approved
    // address. The link carries no authority. A failed delivery leaves approval intact.
    if (!deps.email) return c.json({ error: "unavailable" }, 503);
    if (!notices.take(reviewerId)) return c.json({ error: "busy" }, 429);
    const now = new Date();
    const claim = await requests.updateMany({
      where: {
        id,
        status: "approved",
        notifiedAt: null,
        OR: [
          { noticeClaimedAt: null },
          { noticeClaimedAt: { lt: new Date(now.getTime() - 120_000) } },
        ],
      },
      data: { noticeClaimedAt: now },
    });
    if (!claim.count) return c.json({ error: "unavailable" }, 409);
    const { email } = await requests.findUniqueOrThrow({ where: { id }, select: { email: true } });
    try {
      await deps.email.send({
        to: email,
        subject: "Your WeKruit Headhunter access is approved",
        text: `You can now create your account with this email address.\n\n${signupUrl}`,
        html:
          '<p>You can now <a href="' +
          signupUrl +
          '">create your account</a> with this email address.</p>',
      });
    } catch {
      await requests.updateMany({
        where: { id, noticeClaimedAt: now },
        data: { noticeClaimedAt: null },
      });
      return c.json({ error: "delivery" }, 502);
    }
    await requests.updateMany({
      where: { id, noticeClaimedAt: now },
      data: { notifiedAt: new Date() },
    });
    return c.json({ ok: true });
  });
}
