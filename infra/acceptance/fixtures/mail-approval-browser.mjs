import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { mkdir, readFile } from "node:fs/promises";
import { request } from "node:http";
import { createSecureServer } from "node:http2";
import { createRequire } from "node:module";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createPublicWebServer } from "../../../apps/api/src/public-web.ts";

const testkit = createRequire(new URL("../../../packages/testkit/package.json", import.meta.url));
const { chromium, expect } = testkit("@playwright/test");
const host = "127.0.0.1";

// The product serves the built UI, API and event streams from one listener. The local TLS
// edge gives Chromium HTTP/2 multiplexing for the two pages' concurrent long-lived reads.
export async function openMailBrowserOrigin(
  directory,
  webRoot = fileURLToPath(new URL("../../../apps/web/dist/", import.meta.url)),
  observeStream,
) {
  const key = join(directory, "loopback.key");
  const cert = join(directory, "loopback.crt");
  execFileSync(
    "openssl",
    [
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-days",
      "1",
      "-subj",
      "/CN=localhost",
      "-keyout",
      key,
      "-out",
      cert,
    ],
    { stdio: "ignore" },
  );
  const edge = createSecureServer({ key: await readFile(key), cert: await readFile(cert) });
  const sessions = new Set();
  let product;
  edge.on("session", (session) => {
    sessions.add(session);
    session.once("close", () => sessions.delete(session));
  });
  edge.on("stream", (stream, headers) => {
    stream.on("error", () => {});
    observeStream?.(stream, headers);
    if (!product) {
      stream.respond({ ":status": 503 });
      stream.end();
      return;
    }
    const outgoing = Object.fromEntries(
      Object.entries(headers).filter(([key]) => !key.startsWith(":")),
    );
    outgoing.host = headers[":authority"];
    outgoing["x-forwarded-proto"] = "https";
    const upstream = request(
      {
        hostname: host,
        port: product.address().port,
        method: headers[":method"],
        path: headers[":path"],
        headers: outgoing,
        agent: false,
      },
      (response) => {
        if (stream.closed || stream.destroyed) {
          response.destroy();
          return;
        }
        const safe = Object.fromEntries(
          Object.entries(response.headers).filter(
            ([key]) => !["connection", "keep-alive", "transfer-encoding", "upgrade"].includes(key),
          ),
        );
        stream.respond({ ":status": response.statusCode, ...safe });
        response.on("error", () => stream.close());
        stream.once("close", () => response.destroy());
        response.pipe(stream);
      },
    );
    upstream.on("error", () => {
      if (!stream.destroyed && !stream.closed) stream.close();
    });
    stream.on("aborted", () => upstream.destroy());
    stream.pipe(upstream);
  });
  edge.listen(0, host);
  await once(edge, "listening");
  return {
    origin: `https://${host}:${edge.address().port}`,
    async attach(app) {
      product = await createPublicWebServer({
        root: webRoot,
        allowedHosts: [host],
        app,
        logger: console,
      });
      product.listen(0, host);
      await once(product, "listening");
    },
    async close() {
      for (const session of sessions) session.destroy();
      product?.closeAllConnections();
      await Promise.all(
        [edge, product]
          .filter(Boolean)
          .map((server) => new Promise((resolve) => server.close(resolve))),
      );
    },
  };
}

// All RPCs, event streams and mail writes use their ordinary product transports.
export async function approveInTwoTabs({ origin, cookie, groupId, pending, evidence, report }) {
  const browser = await chromium.launch({
    headless: true,
    args: ["--disable-background-networking"],
  });
  const result = {
    pendingIdentityReads: {},
    answers: [],
    originalReads: [],
    screens: [],
  };
  evidence.browser = result;
  try {
    const context = await browser.newContext({
      ignoreHTTPSErrors: true,
      locale: "en-US",
      viewport: { width: 1440, height: 900 },
    });
    context.setDefaultTimeout(20_000);
    const role = await context.newPage();
    const inbox = await context.newPage();
    let inboxOffline = false;
    await context.route("**/*", (route) => {
      const local = new URL(route.request().url()).origin === origin;
      return local && !(inboxOffline && route.request().frame().page() === inbox)
        ? route.continue()
        : route.abort("internetdisconnected").catch(() => {});
    });
    await context.addCookies(
      cookie.split("; ").map((entry) => {
        const at = entry.indexOf("=");
        return { name: entry.slice(0, at), value: entry.slice(at + 1), url: origin };
      }),
    );
    const card = pending.block.mailReply;
    const anchor = card.inReplyTo;
    const originals = new URLSearchParams({
      view: "inbox",
      role: anchor.roleId,
      mailThread: anchor.inboxKey,
      mailMessage: anchor.emailId,
    });
    for (const [name, tab] of [
      ["role", role],
      ["inbox", inbox],
    ]) {
      tab.on("request", (req) => {
        const path = new URL(req.url()).pathname;
        if (path === "/rpc/threads/answer")
          result.answers.push({ tab: name, input: req.postDataJSON().json });
        if (path === "/rpc/recruiting/globalInbox") {
          const filter = req.postDataJSON().json.thread;
          if (filter) result.originalReads.push({ tab: name, ...filter });
        }
      });
      tab.on("response", async (response) => {
        if (
          !new URL(response.url()).pathname.startsWith("/rpc/") ||
          !response.headers()["content-type"]?.includes("json")
        )
          return;
        const body = await response.text().catch(() => "");
        if (body.includes(pending.messageId) && body.includes(pending.block.approvalEffectId))
          result.pendingIdentityReads[name] = {
            messageId: pending.messageId,
            effectId: pending.block.approvalEffectId,
          };
      });
    }
    const screenDir = report + ".screens";
    await mkdir(screenDir, { recursive: true });
    const capture = async (tab, name) => {
      await tab.screenshot({ path: join(screenDir, name + ".png") });
      result.screens.push(name + ".png");
    };
    const roleCard = role.getByTestId("mail-reply-card").first();
    const inboxCard = inbox.getByTestId("mail-reply-card").first();
    await Promise.all([
      role.goto(origin + "/app/g/" + groupId + "?view=conversation"),
      inbox.goto(origin + "/app?" + originals),
    ]);
    for (const item of [roleCard, inboxCard]) {
      await expect(item).toHaveAttribute("data-status", "needs_approval", { timeout: 45_000 });
      assert.equal(
        await item.getByRole("textbox", { name: "Reply body", exact: true }).inputValue(),
        card.body,
      );
    }
    const originalText = anchor.receivedContent.text;
    const openInbox = inbox.getByTestId("account-inbox");
    const selectedMail = openInbox.getByTestId("email-conversation");
    await expect(selectedMail.getByText(originalText, { exact: true }).first()).toBeVisible();
    assert.ok(result.pendingIdentityReads.role && result.pendingIdentityReads.inbox);
    result.protocol = await role.evaluate(
      () => performance.getEntriesByType("navigation")[0].nextHopProtocol,
    );
    assert.equal(result.protocol, "h2");
    await capture(role, "role-pending");
    await capture(inbox, "inbox-pending");
    const network = await context.newCDPSession(inbox);
    await network.send("Network.enable");
    const setOffline = async (offline) => {
      inboxOffline = offline;
      await network.send("Network.emulateNetworkConditions", {
        offline,
        latency: 0,
        downloadThroughput: -1,
        uploadThroughput: -1,
      });
    };
    await setOffline(true);
    result.offlineProbeFailed = await inbox.evaluate(async () => {
      try {
        await fetch("/api/auth/get-session?connection-check", {
          cache: "no-store",
          signal: AbortSignal.timeout(3000),
        });
        return false;
      } catch {
        return true;
      }
    });
    assert.equal(result.offlineProbeFailed, true);
    const approvedBody = "Thanks for your interest. Which phone number or email would you prefer for our next conversation?";
    assert.notEqual(approvedBody, card.body);
    await roleCard.getByRole("textbox", {name:"Reply body",exact:true}).fill(approvedBody);
    result.approvedBody = approvedBody;
    await roleCard.getByRole("button", { name: "Send", exact: true }).click();
    await expect(roleCard).toHaveAttribute("data-status", "sent", { timeout: 45_000 });
    await capture(role, "role-sent");
    // Capture the offline UI even when the assertion fails. No refresh or navigation happens.
    result.offlinePage = {
      url: inbox.url(),
      text: await openInbox.innerText(),
      cards: await inboxCard.count(),
    };
    await capture(inbox, "inbox-offline");
    await expect(selectedMail.getByText(originalText, { exact: true }).first()).toBeVisible();
    await expect(inboxCard).toHaveAttribute("data-status", "needs_approval");
    assert.equal(new URL(inbox.url()).searchParams.get("mailMessage"), anchor.emailId);
    result.offlinePage.visibleOriginal = {
      messageId: anchor.emailId,
      providerThread: anchor.threadId,
      text: originalText,
    };
    result.offlinePage.cardStatus = await inboxCard.getAttribute("data-status");
    await setOffline(false);
    await expect(inboxCard).toHaveAttribute("data-status", "sent", { timeout: 45_000 });
    await expect(inboxCard.getByRole("button", { name: "Send", exact: true })).toHaveCount(0);
    result.finalState = {
      role: await roleCard.getAttribute("data-status"),
      inbox: await inboxCard.getAttribute("data-status"),
    };
    await capture(inbox, "inbox-reconnected");
    assert.equal(result.answers.length, 1);
    assert.deepEqual(result.answers[0], {
      tab: "role",
      input: {
        groupId,
        messageId: pending.messageId,
        runId: pending.runId,
        answer: { action: "send", body: approvedBody, cc: card.cc },
      },
    });
    const sentLink = roleCard.getByRole("link", { name: /Sent email/i });
    await expect(sentLink).toBeVisible();
    const sentUrl = new URL(await sentLink.getAttribute("href"), origin);
    assert.equal(sentUrl.searchParams.get("mailThread"), anchor.inboxKey);
    assert.ok(sentUrl.searchParams.get("mailMessage"));
    assert.notEqual(sentUrl.searchParams.get("mailMessage"), anchor.emailId);
    const details = roleCard.getByRole("button", { name: "More details", exact: true });
    if ((await details.getAttribute("aria-expanded")) === "false") await details.click();
    const originalLink = roleCard.getByRole("link", {
      name: [anchor.subject, anchor.sender].filter(Boolean).join(" · "),
      exact: true,
    });
    await originalLink.click();
    await role.waitForURL(
      (url) =>
        url.searchParams.get("role") === anchor.roleId &&
        url.searchParams.get("mailThread") === anchor.inboxKey &&
        url.searchParams.get("mailMessage") === anchor.emailId,
    );
    result.originalUrl = role.url();
    try {
      await expect(
        role.getByTestId("email-conversation").getByText(originalText, { exact: true }).first(),
      ).toBeVisible({ timeout: 45_000 });
    } finally {
      result.originalPage = await role.getByTestId("account-inbox").innerText();
      await capture(role, "original-in-mailbox");
    }
    assert.ok(
      result.originalReads.some(
        (read) =>
          read.tab === "role" &&
          read.roleId === anchor.roleId &&
          read.key === anchor.inboxKey &&
          read.emailId === anchor.emailId,
      ),
    );
  } finally {
    await browser.close();
  }
}

/** Use a new browser each time. The worker must persist the next card before a page opens. */
export async function inspectInterviewTurn({ origin, cookie, groupId, report }, kind, card) {
  const browser = await chromium.launch({
    headless: true,
    executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH,
    args: ["--disable-background-networking", "--disable-gpu", "--disable-dev-shm-usage"],
  });
  try {
    const context = await browser.newContext({
      ignoreHTTPSErrors: true, locale: "en-US", timezoneId: "America/Chicago",
      viewport: { width: 1440, height: 900 }, serviceWorkers: "block",
    });
    await context.route("**/*", (route) => new URL(route.request().url()).origin === origin
      ? route.continue() : route.abort("internetdisconnected").catch(() => {}));
    await context.addCookies(cookie.split("; ").map((entry) => {
      const at = entry.indexOf("=");
      return { name: entry.slice(0, at), value: entry.slice(at + 1), url: origin };
    }));
    const page = await context.newPage();
    const writes = [];
    page.on("request", req => {
      if (["/rpc/threads/send", "/rpc/threads/answer"].includes(new URL(req.url()).pathname))
        writes.push(req.method());
    });
    await mkdir(report + ".screens", { recursive: true });
    await page.goto(origin + "/app/g/" + groupId + "?view=conversation");
    try {
      if (!card) {
        await expect(page.getByText("Please coordinate my 30-minute", { exact: false }).first()).toBeVisible({ timeout: 15000 });
      } else if (card.mailReply) {
        const reply = page.locator('[data-testid="mail-reply-card"][data-status="needs_approval"]').last();
        await expect(reply.getByRole("textbox", { name: "Reply body", exact: true }))
          .toHaveValue(card.mailReply.body, { timeout: 15000 });
      } else {
        const approve = card.actions.find(action => action.id === "allow");
        await expect(page.getByRole("button", { name: approve.label, exact: true }).last())
          .toBeEnabled({ timeout: 15000 });
      }
      assert.deepEqual(writes, []);
    } finally {
      await page.screenshot({ path: join(report + ".screens", kind + ".png") });
    }
  } finally {
    await browser.close();
  }
}
