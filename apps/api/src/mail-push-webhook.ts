import type { JobPublisher } from "@rakazo/adapter-kit";
import type { McpOAuthBroker, RemoteConnectorDependencies } from "@rakazo/adapters";
import {
  createSafeRemoteFetch,
  GMAIL_PUSH_PATH,
  INSTANTLY_PUSH_PATH,
  isInstantlyPush,
  receiveGmailPush,
  receiveInstantlyPush,
  recentInstantlyCampaigns,
  syncInstantlyReplyWebhooks,
  watchGmailMailboxes,
} from "@rakazo/adapters";
import type { PrismaClient } from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import { OAuth2Client } from "google-auth-library";
import type { Context, Hono } from "hono";
import { readBoundedBody } from "./http-body.js";

const MAX_BODY_BYTES = 256 * 1024;
const FIRST_CHECK_MS = 30_000;
/** Also how soon a newly connected Gmail is watched; Gmail ends a watch not renewed in 7 days. */
const CHECK_EVERY_MS = 60 * 60_000;

type Deps = {
  prisma: PrismaClient;
  jobs: Pick<JobPublisher, "enqueue">;
  oauth: Pick<McpOAuthBroker, "providerFor">;
  apiUrl: string;
  remote?: RemoteConnectorDependencies;
  signal: AbortSignal;
};

const instantlyKey = () => process.env.INSTANTLY_API_KEY?.trim() || undefined;
/** The Pub/Sub topic Gmail publishes to, and the account its push subscription signs as. */
const gmailPush = () => {
  const topic = process.env.GMAIL_PUSH_TOPIC?.trim();
  const signer = process.env.GMAIL_PUSH_SERVICE_ACCOUNT?.trim();
  return topic && signer ? { topic, signer } : undefined;
};

async function jsonBody(c: Context): Promise<unknown | Response> {
  const body = await readBoundedBody(c.req.raw, MAX_BODY_BYTES);
  if (body === null) return c.json({ error: "Payload too large" }, 413);
  try {
    return JSON.parse(body) as unknown;
  } catch {
    return c.json({ error: "Invalid JSON" }, 400);
  }
}

/**
 * Mail services' reply notices. Each one starts the reply check-in of the conversations it names,
 * and the services are kept pointed at this deployment: one Instantly reply webhook per campaign of
 * its own, and a Gmail watch on each connected recruiter mailbox when it has a Pub/Sub topic.
 */
export function mountMailPush(app: Hono, deps: Deps): void {
  const gmailVerifier = new OAuth2Client();
  let gmailMailboxes: Awaited<ReturnType<typeof watchGmailMailboxes>> = new Map();
  const fetch = createSafeRemoteFetch(deps.remote?.fetch, deps.remote?.resolveHostname);
  const gmailToken = async (
    server: Parameters<typeof deps.oauth.providerFor>[0] & { spaceId: string; userId: string },
  ) => {
    const provider = await deps.oauth.providerFor(server, server);
    return (await provider?.tokens())?.access_token;
  };

  app.post(INSTANTLY_PUSH_PATH, async (c) => {
    const key = instantlyKey();
    if (!key || !isInstantlyPush(c.req.header("authorization"), key))
      return c.json({ error: "Unauthorized" }, 401);
    const payload = await jsonBody(c);
    if (payload instanceof Response) return payload;
    await receiveInstantlyPush(deps, payload);
    return c.json({ ok: true });
  });

  // Pub/Sub signs each push with a Google ID token for the subscription's service account.
  app.post(GMAIL_PUSH_PATH, async (c) => {
    const config = gmailPush();
    const token = c.req.header("authorization")?.replace(/^Bearer /, "");
    if (!config || !token) return c.json({ error: "Unauthorized" }, 401);
    try {
      const ticket = await gmailVerifier.verifyIdToken({
        idToken: token,
        audience: new URL(GMAIL_PUSH_PATH, deps.apiUrl).href,
      });
      const claims = ticket.getPayload();
      if (claims?.email !== config.signer || !claims.email_verified)
        return c.json({ error: "Unauthorized" }, 401);
    } catch {
      return c.json({ error: "Unauthorized" }, 401);
    }
    const payload = await jsonBody(c);
    if (payload instanceof Response) return payload;
    await receiveGmailPush(
      { ...deps, fetch: (url, init) => fetch(url, init), token: gmailToken },
      gmailMailboxes,
      payload,
    );
    return c.json({ ok: true });
  });

  // A deployment the services cannot reach (a laptop) is not registered; an emulated network is.
  if (new URL(deps.apiUrl).protocol !== "https:" && !deps.remote?.fetch) return;
  const every = (ms: number, check: () => Promise<void>) => {
    let running = false;
    const run = async () => {
      if (running || deps.signal.aborted) return;
      running = true;
      try {
        await check();
      } finally {
        running = false;
      }
    };
    setTimeout(() => void run(), FIRST_CHECK_MS).unref();
    setInterval(() => void run(), ms).unref();
  };
  every(CHECK_EVERY_MS, async () => {
    const apiKey = instantlyKey();
    if (!apiKey) return;
    try {
      const outcome = await syncInstantlyReplyWebhooks({
        fetch: (url, init) => fetch(url, init),
        apiKey,
        apiUrl: deps.apiUrl,
        campaignIds: await recentInstantlyCampaigns(deps.prisma, new Date()),
        signal: AbortSignal.any([deps.signal, AbortSignal.timeout(60_000)]),
      });
      if (!("added" in outcome) || outcome.added || outcome.removed)
        getLogger().info("mail_push.instantly.webhooks", outcome);
    } catch (error) {
      getLogger().warn("mail_push.instantly.webhook_failed", { reason: String(error) });
    }
  });
  every(CHECK_EVERY_MS, async () => {
    const config = gmailPush();
    if (!config) return;
    try {
      gmailMailboxes = await watchGmailMailboxes({
        prisma: deps.prisma,
        topic: config.topic,
        fetch: (url, init) => fetch(url, init),
        signal: deps.signal,
        token: gmailToken,
      });
      getLogger().info("mail_push.gmail.watched", { mailboxes: gmailMailboxes.size });
    } catch (error) {
      getLogger().warn("mail_push.gmail.watch_failed", { reason: String(error) });
    }
  });
}
