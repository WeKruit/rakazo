#!/usr/bin/env node
// Release check: the signed-in Home and the left-nav pages open within their time budget, in a
// real browser.
//
//   RAKAZO_ORIGIN=<public origin> RAKAZO_EMAIL=… RAKAZO_PASSWORD=… [RAKAZO_SESSION_FILE=…] \
//   node infra/acceptance/home-load.mjs [--shell-ms 6000] [--roles-ms 10000] [--overview-ms 15000] \
//     [--view-ms 15000] [--view-complete-ms 45000] [--views contacts,inbox,interview]
//
// Measures, from navigation start: the greeting (page shell), the sidebar's role list, and the
// first Overview numbers. Then opens Contacts, Sequence, Inbox and Interview for all roles, the
// way the left nav does, and fails if one keeps loading, shows a load error or the sidebar's
// roles never appear there. Run it on an account with many roles; that is where Home got slow.
// Exit 0 = within budget, 1 = Home too slow or broken, 4 = only a left-nav page failed, 2 = usage,
// 3 = could not sign in (auth's
// rate limit after recent sign-ins; not a product failure). Read-only; secrets are never printed.
// RAKAZO_SESSION_FILE keeps the signed-in session between runs (keep it outside the repo), so
// releases reuse one sign-in instead of tripping auth's rate limit.

import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { browserLogin } from "./account-isolation-checks.mjs";

// The release machine provides Playwright globally (NODE_PATH), which only require() searches.
const { chromium } = createRequire(import.meta.url)("playwright");

const args = process.argv.slice(2);
const option = (name, fallback) => {
  const index = args.indexOf(name);
  return index >= 0 ? Number(args[index + 1]) : fallback;
};
const budgets = {
  shell: option("--shell-ms", 6_000),
  roles: option("--roles-ms", 10_000),
  overview: option("--overview-ms", 15_000),
};
// A nav page shows each role as it arrives: the first roles must show within --view-ms, and
// every role on the page must finish within --view-complete-ms.
const viewBudget = option("--view-ms", 15_000);
const completeBudget = option("--view-complete-ms", 45_000);
const viewsAt = args.indexOf("--views");
const views =
  viewsAt >= 0 ? args[viewsAt + 1].split(",") : ["contacts", "inbox", "interview"];
// People and companies on these pages can be called Autumn or Apollo, so only supplier-only names count.
const VENDORS =
  /\b(?:exa|coresignal|fullenrich|contactout|leadmagic|instantly|composio|juicebox|serper)\b/i;
const origin = (process.env.RAKAZO_ORIGIN ?? process.env.RAKAZO_URL ?? "").replace(/\/$/, "");
const { email, password, sessionFile, matches } = browserLogin(process.env);
if (
  !origin ||
  !email ||
  !password ||
  [...Object.values(budgets), viewBudget, completeBudget].some((ms) => !(ms > 0))
) {
  console.error("Usage: RAKAZO_ORIGIN=… RAKAZO_EMAIL=… RAKAZO_PASSWORD=… node home-load.mjs");
  process.exit(2);
}

const browser = await chromium.launch();
try {
  const viewport = { width: 1440, height: 900 };
  const signedIn = async (context) => {
    const me = await context.request.post(`${origin}/rpc/me`, {
      headers: { "content-type": "application/json", origin },
      data: "{}",
      failOnStatusCode: false,
    });
    return me.status() === 200 && (!matches || matches((await me.json()).json));
  };
  let context =
    sessionFile && existsSync(sessionFile)
      ? await browser.newContext({ viewport, storageState: sessionFile })
      : undefined;
  if (!context || !(await signedIn(context))) {
    await context?.close();
    context = await browser.newContext({ viewport });
    let status = 0;
    // Auth's limit clears within a minute; one wait keeps a busy release from skipping the check.
    for (const wait of [0, 60_000]) {
      await new Promise((resolve) => setTimeout(resolve, wait));
      const signIn = await context.request.post(`${origin}/api/auth/sign-in/email`, {
        headers: { origin },
        data: { email, password },
        failOnStatusCode: false,
      });
      status = signIn.status();
      if (status !== 429) break;
    }
    if (status !== 200) {
      if (matches) throw new Error(`Isolated Stage sign-in failed (${status})`);
      console.log(`SKIP sign-in status ${status}`);
      process.exit(3);
    }
    if (sessionFile) await context.storageState({ path: sessionFile });
  }
  if (matches && !(await signedIn(context))) throw new Error("Unexpected isolated Stage browser account");
  const page = await context.newPage();
  const errors = [];
  const pending = [];
  page.on("response", (response) => {
    if (!response.url().includes("/rpc/") || response.status() < 500) return;
    const at = new Date().toISOString().slice(11, 19);
    // The body tells a proxy's dropped connection from a cutover or a refusal, so keep its start.
    const seen = Promise.race([
      response.text(),
      new Promise((resolve) => setTimeout(resolve, 3_000, "")),
    ])
      .catch(() => "")
      .then((body) => {
        const start = body.replace(/\s+/g, " ").trim().slice(0, 150);
        errors.push(
          `${new URL(response.url()).pathname} ${response.status()} at ${at}Z${start ? ` "${start}"` : ""}`,
        );
      });
    pending.push(seen);
  });
  const start = Date.now();
  await page.goto(`${origin}/`, { waitUntil: "commit" });
  const deadline = Math.max(...Object.values(budgets)) + 5_000;
  const mark = (condition) =>
    page
      .waitForFunction(condition, null, { timeout: deadline, polling: 100 })
      .then(() => Date.now() - start)
      .catch(() => null);
  const [shell, roles, overview] = await Promise.all([
    mark(() => document.querySelector('[data-testid="home-greeting"]') !== null),
    mark(
      () =>
        document.querySelector('nav[aria-label="Role conversations"] button') !== null &&
        !document.body.innerText.includes("Loading roles"),
    ),
    mark(
      () =>
        document.querySelector(
          '[data-testid="home-overview"][data-state="ready"], [data-testid="home-overview"][data-state="error"]',
        ) !== null,
    ),
  ]);
  const overviewFailed = await page
    .locator('[data-testid="home-overview"][data-state="error"]')
    .isVisible()
    .catch(() => false);
  const results = { shell, roles, overview };
  let failed = false;
  for (const [name, ms] of Object.entries(results)) {
    const ok = ms !== null && ms <= budgets[name];
    failed ||= !ok;
    console.log(
      `${ok ? "PASS" : "FAIL"} home ${name} ${ms === null ? "never appeared" : `${ms} ms`} (budget ${budgets[name]} ms)`,
    );
  }
  if (overviewFailed) {
    failed = true;
    console.log("FAIL home overview shows an error");
  }
  const homeFailed = failed;
  for (const view of views) {
    const mainTestId = "account-recruiting-view";
    if (view === "contacts") {
      // Right after a release the account's Contacts list may still be built for the first
      // time; the list answers preparing:true and the page shows its loading state. Wait for
      // the build (up to 5 minutes) before timing the page, and say how long it took.
      const started = Date.now();
      let preparing = true;
      while (preparing && Date.now() - started < 300_000) {
        const list = await context.request.post(`${origin}/rpc/recruiting/contacts/list`, {
          headers: { origin },
          data: { json: { filters: {}, limit: 1 } },
          failOnStatusCode: false,
        });
        preparing = list.ok() && (await list.json().catch(() => null))?.json?.preparing === true;
        if (preparing) await new Promise((resolve) => setTimeout(resolve, 5_000));
      }
      if (Date.now() - started > 1_000)
        console.log(
          `${preparing ? "FAIL" : "PASS"} contacts list ${preparing ? "still building after" : "built after"} ${Date.now() - started} ms`,
        );
      if (preparing) failed = true;
    }
    const opened = Date.now();
    await page.goto(`${origin}/app?view=${view}&role=all`, {
      waitUntil: "commit",
    });
    const until = (complete, timeout) =>
      page
        .waitForFunction(
          ({ complete, mainTestId, view }) => {
            const main = document.querySelector(`[data-testid="${mainTestId}"]`);
            if (
              main === null ||
              document.querySelector('nav[aria-label="Role conversations"] button') === null ||
              document.body.innerText.includes("Loading roles")
            )
              return false;
            // A loading status is a spinner or a line ending in "…"; a static note such as an
            // empty state also uses role="status" but is not still loading.
            const loading = [...main.querySelectorAll('[role="status"]')].filter(
              (node) =>
                node.matches('[data-slot="spinner"]') ||
                node.querySelector('[data-slot="spinner"]') !== null ||
                /…\s*$/.test(node.textContent ?? ""),
            );
            if (view === "contacts") {
              const ready = main.querySelector("tbody tr") !== null ||
                main.innerText.includes("No contacts match.");
              return ready && (!complete || loading.length === 0);
            }
            if (complete) return loading.length === 0;
            // Shown: no page-level loading, and a role (or the empty state) is on screen.
            return (
              loading.every((node) => node.closest('[aria-busy="true"]')) &&
              (main.querySelector("section[aria-label]:not([aria-busy])") !== null ||
                main.querySelectorAll("section[aria-label]").length === 0)
            );
          },
          { complete, mainTestId, view },
          { timeout, polling: 100 },
        )
        .then(() => Date.now() - opened)
        .catch(() => null);
    const [ms, done] = await Promise.all([until(false, completeBudget), until(true, completeBudget)]);
    const broken = await page
      .getByTestId(mainTestId)
      .getByText(/^Could not (load|read)/)
      .first()
      .isVisible()
      .catch(() => false);
    // Platform suppliers stay behind the product; only connections the recruiter made may show.
    const text = await page
      .getByTestId(mainTestId)
      .innerText()
      .catch(() => "");
    const vendor = text.match(VENDORS)?.[0];
    // The shell can show cached rows or an empty state while the account query fails. One role,
    // as the page reads it (role by role): five at once ran ~600 statements and 9 s on prod.
    const account = await context.request.post(`${origin}/rpc/recruiting/accountView`, {
      headers: { origin },
      data: { json: { view, limit: 1 } },
      failOnStatusCode: false,
    });
    console.log(`${account.ok() ? "PASS" : "FAIL"} ${view} account query HTTP ${account.status()}`);
    const ok = account.ok() && ms !== null && ms <= viewBudget && done !== null && done <= completeBudget && !broken && !vendor;
    failed ||= !ok;
    console.log(
      `${ok ? "PASS" : "FAIL"} ${view} ${ms === null ? "never showed" : `shown ${ms} ms`}${ms !== null ? (done === null ? ", roles never finished loading" : `, all roles ${done} ms`) : ""}${broken ? ", shows a load error" : ""}${vendor ? `, shows supplier name "${vendor}"` : ""} (budget ${viewBudget} ms, all roles ${completeBudget} ms)`,
    );
  }
  await Promise.all(pending);
  if (errors.length) console.log(`server errors: ${[...new Set(errors)].join(", ")}`);
  process.exitCode = homeFailed ? 1 : failed ? 4 : 0;
} finally {
  await browser.close();
}
