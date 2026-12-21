import { loopbackBrowserRequest, loopbackMailOrigin } from "./fixtures/loopback-mail.mjs";
import { candidateMaterialOrigin } from "./fixtures/candidate-public-documents.mjs";
import { fillRecruiterForm } from "./recruiter-form.mjs";
// The simulated customer's browser (simulated-customer.mjs --ui): the recruiter uses the real
// pages instead of the API. It types in the chat composer, presses the buttons on cards, opens
// pages such as Sent emails, Inbox and Contacts and reads what they show, and every step leaves a
// screenshot. A missing action remains visible to the recruiter and reviewer.
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import path from "node:path";
import { edgeDetail, isRoleGroup, recruiterFile, sleep } from "./real-user-session.mjs";

/** Clicks, or false when the control never becomes clickable within 10 s. */
const press = (target) =>
  target
    .click({ timeout: 10_000 })
    .then(() => true)
    .catch(() => false);
// The recruiter can select any rendered control label, including a long mail subject, sender and date.
function renderedControlNames(nodes) {
  return nodes.map(node => (node.getAttribute("aria-label") || node.innerText || "").trim().replace(/\s+/g, " "));
}
// A modal owns the interaction until the recruiter chooses one of its controls.
/** The recruiter's device clock zone; the web composer sends it with every message. */
export function deviceTimeZone(chinese) {
  return process.env.RAKAZO_SIM_TIME_ZONE || (chinese ? "Asia/Shanghai" : "America/New_York");
}

export function dialogMoveProblem(screen, move) {
  if (screen?.dialogOpen && !screen.chatComposerVisible && move.action === "say")
    return "This dialog has no chat composer. Choose your next action from the visible controls, or end the session.";
  return null;
}
let browser;
/** Use the actual route, since several unsent roles can still have the same title. */
export function composerChat(screen, groups) {
  if (!screen?.chatComposerVisible) return;
  const { pathname } = new URL(screen.url, "http://page");
  if (!pathname.startsWith("/app/g/")) return;
  const group = groups.find(g => pathname === "/app/g/" + encodeURIComponent(g.id));
  if (!group) throw new Error("The visible conversation is outside this play");
  return group;
}

/** Resolve the intended role without substituting another busy conversation. */
export function roleForStop(groups, chat) {
  const matches = groups.filter(group => isRoleGroup(group) &&
    (!chat || group.id === chat || group.name === chat));
  return matches.length === 1 ? matches[0] : null;
}

// First visible content can precede the last loading indicator. Keep the stricter
// page-ready measurement for acceptance, even when another panel is still busy.
export function observePageLoad(load, text, busy, content, elapsedMs, totalMs = elapsedMs) {
  const seconds = Math.round(elapsedMs / 100) / 10;
  load.loading = busy || /加载中|正在加载|\bLoading\b[^\n]*(…|\.\.\.)/.test(text);
  load.loadingObserved ||= load.loading;
  if (content && load.firstContentSeconds == null) {
    load.firstContentSeconds = seconds;
    load.loadingAtFirstContent = load.loading;
  }
  const ready = content && !load.loading && text.trim().length >= 20;
  if (ready) {
    // The judge keeps the entire action, including any preceding role switch.
    load.loadSeconds ??= Math.round(totalMs / 100) / 10;
    load.targetReadySeconds ??= seconds;
  }
  return ready;
}

/** The measured waits behind a screen, each named for what it measured (liveCF: a timed-out brief read as a load time). */
export function screenTiming(screen) {
  const parts = [];
  if (Number.isFinite(screen.roleSwitchSeconds))
    parts.push(`the role switch took ${screen.roleSwitchSeconds} s before the view's link was followed`);
  if (Number.isFinite(screen.firstContentSeconds))
    parts.push(`the requested view's first marker showed ${screen.firstContentSeconds} s after the link (other parts may still be loading)`);
  else if (screen.firstContentSeconds === null) parts.push("the requested marker was not observed");
  const timedOut = screen.settleTimedOut || screen.targetStatus === "timed_out";
  if (Number.isFinite(screen.targetReadySeconds))
    parts.push(timedOut
      ? `it looked ready after ${screen.targetReadySeconds} s but did not hold still before the harness stopped waiting`
      : `ready after ${screen.targetReadySeconds} s from the link`);
  if (Number.isFinite(screen.loadSeconds))
    parts.push(timedOut && !Number.isFinite(screen.targetReadySeconds)
      ? `not ready when the harness stopped waiting at least ${screen.loadSeconds} s after the move began (a lower bound)`
      : timedOut ? `${screen.loadSeconds} s from the move to that reading` : `total wait was ${screen.loadSeconds} s`);
  if (screen.targetStatus) parts.push(`target view status was ${screen.targetStatus}`);
  return parts.length ? `, ${parts.join(", ")}` : "";
}

// Account pages a recruiter opens from the sidebar, and the pages inside one role.
export const ACCOUNT_PAGES = [
  "contacts",
  "shortlist",
  "inbox",
  "interview",
  "analytics",
];
export const ROLE_PAGES = ["conversation", "results", "brief", ...ACCOUNT_PAGES];
// Buttons that send email or grant a standing send permission. The harness checks the recipients
// before it lets the recruiter press one, and never presses a standing permission.
export const SEND_BUTTON = /^(Confirm and send|确认发送|确认并发送|发送|Send)$/i;
export const STANDING_BUTTON = /(Send when I say send|always|don't ask again|一律|总是|以后都|不再问)/i;

// `cookie` is the API client's session for the same account: the browser reuses it instead of
// signing in again (sign-ins are rate limited across every test on the environment).
export async function openUi({ origin, email, password, cookie, chinese, out, mobile = false, readCandidateDocument }) {
  const testkit = createRequire(new URL("../../packages/testkit/package.json", import.meta.url));
  const loopbackMail = process.env.RAKAZO_SIM_LOOPBACK_MAIL_ONLY === "1";
  if (loopbackMail) loopbackMailOrigin(origin);
  browser ??= await testkit("@playwright/test").chromium.launch({
    ...(process.env.RAKAZO_SIM_SYSTEM_CHROMIUM === "1" ? { executablePath: "/usr/bin/chromium" } : {}),
    // Chromium also applies this closed local proxy to redirects and popup navigations.
    ...(loopbackMail ? { args: ["--proxy-server=http://127.0.0.1:1", "--proxy-bypass-list=127.0.0.1"] } : {}),
  });
  // A phone-width journey uses a phone's screen, so layout and touch problems show up too.
  const context = await browser.newContext({
    ...(mobile
      ? { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true }
      : { viewport: { width: 1440, height: 900 } }),
    ...(loopbackMail ? { serviceWorkers: "block" } : {}),
    // A real recruiter's browser is on their local clock, not the test machine's UTC.
    timezoneId: deviceTimeZone(chinese),
  });
  if (loopbackMail) {
    await context.route("**/*", route => loopbackBrowserRequest(route.request().url(), origin)
      ? route.continue() : route.abort("blockedbyclient"));
  }
  // This isolated public host serves only documents supplied by candidates in this play.
  // An unregistered path has no material. No requests to the host leave Chromium.
  await context.route(url => url.origin === candidateMaterialOrigin, async route => {
    const request = route.request();
    const response = request.method() === "GET" && readCandidateDocument
      ? await readCandidateDocument(request.url()) : new Response(null, { status: 404 });
    return route.fulfill({
      status: response.status,
      headers: Object.fromEntries(response.headers),
      body: Buffer.from(await response.arrayBuffer()),
    });
  });
  if (cookie)
    await context.addCookies(
      cookie.split("; ").map((pair) => {
        const at = pair.indexOf("=");
        return {
          name: pair.slice(0, at),
          value: pair.slice(at + 1),
          url: origin,
          secure: origin.startsWith("https:"),
          httpOnly: true,
          sameSite: "Lax",
        };
      }),
    );
  const startedAt = Date.now();
  for (let attempt = 0; !cookie; attempt += 1) {
    const response = await context.request.post(`${origin}/api/auth/sign-in/email`, {
      headers: { origin },
      ...(loopbackMail ? { maxRedirects: 0 } : {}),
      data: { email, password },
      failOnStatusCode: false,
    });
    if (response.ok()) break;
    if (response.status() !== 429 || attempt >= 4) {
      const headers = new Headers(response.headers());
      const text = await response.text().catch(() => "");
      throw new Error(
        `browser sign-in ${response.status()} ${edgeDetail(headers, text, attempt + 1, startedAt)}`,
      );
    }
    await sleep(60_000);
  }
  // When the first person showed on the recruiter's own screen: a row in the chat's live table or
  // in the Results table, stamped by the page itself (the user's measure of "first person").
  await context.addInitScript(() => {
    const marks = {
      // The role chat's live table is mounted (empty until a person arrives): splits the time to
      // the first person into "waiting for the screen" and "waiting for the person".
      chatTableMounted: "[data-live-search-slot]",
      // The role's own chat table, once the page knows which role it is (round AI 12-10: people
      // were saved 10 s before the first row showed; this splits navigation, role and person).
      roleChatTable: "[data-live-search-slot][data-role-known]",
      chatTableStreamed: "table[data-live-search] tr[data-streamed]",
      chatTable: "[data-message-id] tr[data-candidate-key], table[data-live-search] tr[data-candidate-key]",
      resultsRow: "section.candidate-viewport tbody tr, ul[data-candidate-grid] > li",
    };
    const check = () => {
      const seen = JSON.parse(sessionStorage.getItem("rakazo.firstSeen") || "{}");
      let changed = false;
      // The authenticated roster identifies which paths belong to roles at readback.
      const group = location.pathname.startsWith("/app/g/") &&
        ((seen.byPath ??= {})[location.pathname] ??= {});
      for (const [mark, selector] of [["roleChatOpened", null], ["roleTranscript", '[data-testid="transcript"]'], ["roleSlot", "[data-live-search-slot]"]])
        if (group && !group[mark] && (!selector || document.querySelector(selector))) {
          group[mark] = new Date().toISOString();
          changed = true;
        }
      for (const [mark, selector] of Object.entries(marks))
        if (!seen[mark] && document.querySelector(selector)) {
          seen[mark] = new Date().toISOString();
          changed = true;
        }
      // When the recruiter first opened a role's Results, so its first row is timed from the open,
      // not from the first message (round BD: the sim opened Results minutes after rows existed).
      if (!seen.resultsOpened && new URLSearchParams(location.search).get("view") === "results") {
        seen.resultsOpened = new Date().toISOString();
        changed = true;
      }
      if (changed) sessionStorage.setItem("rakazo.firstSeen", JSON.stringify(seen));
    };
    new MutationObserver(check).observe(document, { subtree: true, childList: true });
  });
  let page = await context.newPage();
  // Retain only the exact public receipt for a recruiting action made in this browser.
  const actionReceipts = [];
  const rpcCalls = new Map();
  const rpcSince = new Date().toISOString();
  context.on("request", (request) => {
    const requested = new URL(request.url());
    if (requested.origin !== new URL(origin).origin) return;
    const route = requested.pathname;
    if (route.startsWith("/rpc/")) {
      const call = route.slice(5);
      rpcCalls.set(call, (rpcCalls.get(call) ?? 0) + 1);
    }
    if (!["/rpc/threads/send", "/rpc/threads/answer"].includes(route)) return;
    const input = request.postDataJSON()?.json;
    if (!input?.groupId) return;
    actionReceipts.push({ at: Date.now(), receipt: (async () => {
      const response = await request.response();
      if (!response?.ok()) return null;
      const result = (await response.json()).json;
      if (route.endsWith("/send") && Number.isInteger(result?.seq))
        return { groupId: input.groupId, seq: result.seq };
      if (route.endsWith("/answer") && result?.ok && input.messageId)
        return { groupId: input.groupId, cardId: input.messageId };
      return null;
    })().catch(() => null) });
  });
  let shots = 0;
  // How long the last page took to show, for the judge (slow or stuck pages are a UX failure).
  let lastLoad = null;
  let clickProblem;
  let openedLink = null;
  let openedDisclosure = null;
  let openedSelect = null;
  let lastPressAt;
  const briefName = /^(Job brief|岗位需求)$/;
  const briefPanel = () => page.getByRole("complementary", { name: briefName });
  const briefContent = () => briefPanel().locator('[data-slot="card-title"]')
    .filter({ hasText: /^(Must-haves|必须条件|必须有)$/ });
  // The app streams continuously. Keep waiting for one second of stable text, up to 30 s.
  const settle = async (load = {}, at = Date.now(), destination, started = at) => {
    let last = "";
    let stableSince = Date.now();
    const brief = destination?.searchParams.get("brief") === "1";
    const shortlist = destination?.searchParams.get("view") === "shortlist";
    const directory = page.getByRole("region", { name: /^(Shortlist|候选名单)$/ });
    const account = page.getByTestId("account-recruiting-view");
    for (const until = Date.now() + 30_000; Date.now() < until; await sleep(300)) {
      // A hidden <main> (the conversation shell under Home) reports its whole textContent from
      // innerText, skeleton included: settle reads the page the recruiter sees (U12, 12-15); on Home (no visible <main>) it reads the page body, as view does.
      const text = await page
        .locator("main:visible, body:not(:has(main:visible))")
        .first()
        .innerText()
        .catch(() => "");
      const busy = await page.locator('[aria-busy="true"]:visible, [role="progressbar"]:visible').count();
      let content = text.trim().length >= 20;
      if (brief || shortlist) {
        // A tab label, sidebar or previous view can already have 20 characters.
        const current = new URL(page.url());
        const matched = current.origin === destination.origin && current.pathname === destination.pathname &&
          ["view", "role", "brief"].every(key => current.searchParams.get(key) === destination.searchParams.get(key));
        if (brief) {
          if (matched && await briefPanel().locator(':scope > section > p[role="alert"]').isVisible()) {
            load.targetStatus = "failed";
            return;
          }
          if (matched && await briefPanel().getByText(/^(No role linked yet\. Describe the role in this conversation\.|尚未关联岗位。请在这个对话中描述岗位。)$/).isVisible()) {
            load.targetStatus = "unavailable";
            return;
          }
          content = matched && await briefContent().isVisible();
        } else content = matched &&
          (current.pathname === "/app"
            ? await account.locator('a[aria-current="page"][href*="view=shortlist"]').isVisible() &&
              await account.locator('section:not([aria-busy=true]) > ul > li:visible')
                .or(account.getByText(/^(No roles yet\.|还没有职位。|0 people|0 loaded|0 人|已加载 0 人)$/)).first().isVisible()
            : await directory.locator("[data-candidate-name]:visible")
                .or(directory.getByText(/^(No shortlisted candidates (yet|match these filters)\.|暂无入选候选人。|没有符合这些筛选的入选候选人。)$/))
                .first().isVisible());
      }
      const now = Date.now();
      const ready = observePageLoad(load, text, Boolean(busy), content, now - at, now - started);
      if (text !== last || !ready) {
        last = text;
        stableSince = Date.now();
      } else if (Date.now() - stableSince >= 1_000) {
        if (brief || shortlist) load.targetStatus = "ready";
        return;
      }
    }
    load.settleTimedOut = true;
    if (brief || shortlist) load.targetStatus = "timed_out";
    // Preserve the full wait as a lower bound when the page never became ready.
    load.loadSeconds ??= Math.round((Date.now() - started) / 100) / 10;
  };
  const open = async (url, link, switchAt) => {
    lastLoad = null;
    openedLink = null;
    openedDisclosure = null;
    openedSelect = null;
    const destination = new URL(origin + url);
    const load = { navigation: link ? "link" : "document", firstContentSeconds: null, loadAttribution: "unknown" };
    const seen = [];
    const record = (request) => {
      if (!request.url().includes("/rpc/")) return;
      const { startTime, requestStart } = request.timing();
      if (startTime < at) return;
      const doneMs = Date.now() - at;
      const kind = (request.postData() ?? "").match(/"kind":"(\w+)"/)?.[1];
      const path = new URL(request.url()).pathname.replace("/rpc/", "");
      // Concurrent calls are diagnostics only. Neither requestStart nor a background
      // RPC's duration establishes how much of the visible wait it caused.
      seen.push(request.response().then(response => {
        const upstream = response?.headers()["x-envoy-upstream-service-time"];
        return {
          call: kind ? `${path}#${kind}` : path,
          doneMs,
          serverMs: /^\d+$/.test(upstream) ? Number(upstream) : null,
          requestStartMs: requestStart >= 0 ? Math.round(requestStart) : null,
        };
      }).catch(() => null));
    };
    const at = Date.now();
    if (switchAt !== undefined) load.roleSwitchSeconds = (at - switchAt) / 1000;
    page.on("requestfinished", record);
    try {
      if (link) {
        await link.click({ timeout: 10_000 });
        // An interrupted in-page navigation is a failed open, not a load of the previous page.
        await page.waitForURL(next => next.origin === destination.origin && next.pathname === destination.pathname &&
          ["view", "role", "brief"].every(key => next.searchParams.get(key) === destination.searchParams.get(key)), { timeout: 10_000 })
          .catch(() => { throw new Error(`The visible link did not open ${url}.`); });
      } else await page.goto(destination.href, { waitUntil: "domcontentloaded", timeout: 60_000 });
      await settle(load, at, destination, switchAt);
    } catch (error) {
      lastLoad = { ...load, targetStatus: "failed" };
      throw error;
    } finally {
      page.off("requestfinished", record);
    }
    const calls = (await Promise.all(seen)).filter(Boolean).sort((a, b) => b.doneMs - a.doneMs).slice(0, 8);
    lastLoad = { ...load, ...(calls.length ? { calls } : {}) };
    if (load.targetStatus && load.targetStatus !== "ready")
      throw new Error(`Target view ${load.targetStatus}.`);
  };
  // A recruiter follows the one visible navigation link to a page instead of reloading the app.
  const navLink = async (url) => {
    const link = page.locator(`nav a[href=${JSON.stringify(url)}]:not([target]):visible`);
    return await link.count() === 1 ? link : undefined;
  };
  // Sidebar role buttons expose names, which can repeat. Directory links expose the exact group.
  const openBrief = async (path, current) => {
    lastLoad = null;
    const switching = current.origin !== origin || current.pathname !== path;
    if (!switching && current.searchParams.get("brief") === "1") {
      // Re-reading an open panel is not another navigation or load sample.
      const state = {};
      await settle(state, Date.now(), current);
      lastLoad = { targetStatus: state.targetStatus === "ready" ? "already_open" : state.targetStatus };
      if (state.targetStatus !== "ready") throw new Error(`Target view ${state.targetStatus}.`);
      return;
    }
    const switchAt = switching ? Date.now() : undefined;
    const directory = page.getByRole("region", { name: /^(All roles|全部岗位)$/ });
    try {
      if (switching) {
        const roles = page.getByRole("button", { name: /^(Role directory|岗位目录)$/ });
        if (!await roles.isVisible()) {
          const menu = page.getByRole("button", { name: /^(Open navigation|Show navigation|打开导航|显示导航)$/ });
          if (await menu.isVisible()) await menu.click({ timeout: 10_000 });
        }
        await roles.click({ timeout: 10_000 });
        await directory.locator('[aria-live="polite"], [role="alert"]').first().waitFor({ timeout: 30_000 });
        const role = directory.locator(`a[href=${JSON.stringify(path + "?view=conversation")}]:visible`);
        const next = directory.getByRole("button", { name: /^(Next|下一步)$/ });
        while (!await role.count()) {
          if (await directory.getByRole("alert").count()) throw new Error("Role directory failed to load.");
          if (!await next.isVisible() || !await next.isEnabled()) {
            lastLoad = { targetStatus: "unavailable", roleSwitchSeconds: (Date.now() - switchAt) / 1000 };
            throw new Error("The requested role is not available in the directory.");
          }
          const range = directory.locator('p[aria-live="polite"]');
          const previous = await range.innerText();
          await next.click({ timeout: 10_000 });
          await range.filter({ hasNotText: previous }).waitFor({ timeout: 10_000 });
        }
        await role.click({ timeout: 10_000 });
        await page.waitForURL(url => url.origin === origin && url.pathname === path, { timeout: 30_000 });
      }
      const link = page.getByRole("link", { name: briefName })
        .and(page.locator(`a[href^=${JSON.stringify(path + "?")}][href*="brief=1"]:visible`)).first();
      const href = await link.getAttribute("href", { timeout: 30_000 });
      if (new URL(href, origin).searchParams.get("brief") !== "1") throw new Error("Invalid job brief link.");
      await open(href, link, switchAt);
    } catch (error) {
      lastLoad ??= { targetStatus: "failed", ...(switching ? { roleSwitchSeconds: (Date.now() - switchAt) / 1000 } : {}) };
      throw error;
    }
  };
  // The numbers the page shows for a role, by what each counts (the page marks them): measured
  // against the server's people count at the same moment (gap board K6).
  // The open page's own numbers: a count inside navigation belongs to a listed item, such as
  // another role's "23 of 20 found" in the sidebar (reuse-pair round: compared with the open role).
  const shownCounts = () =>
    page.locator("[data-count]:visible").evaluateAll((nodes) => nodes.filter((node) => !node.closest("nav")).map((node) => ({
      count: node.dataset.count, scope: node.dataset.countScope ?? null, value: Number(node.dataset.countValue),
    })).filter((item) => Number.isFinite(item.value))).catch(() => []);
  const activePanel = async () => {
    const layers = [
      // An open dropdown menu (Display columns, row actions) sits above the page until closed.
      page.locator('[role="menu"]:visible'),
      page.locator('[role="dialog"]:visible, [role="alertdialog"]:visible, dialog[open]:visible'),
      page.locator("[data-stacked-conversation-panel]:visible"),
      page.locator('[data-testid="recruiting-detail-panel"]:visible'),
    ];
    for (const layer of layers) {
      const panel = layer.last();
      if (await panel.isVisible()) return panel;
    }
    return null;
  };
  const conversationBeside = async () => {
    // Every way a role chat shows beside a page: stacked, docked, and the role workspace's chat
    // pane beside Results (round X: the pane opened and the click was measured as doing nothing).
    const beside = page.locator("[data-stacked-conversation-panel]:visible, [data-docked-conversation]:visible, section.hire-role-chat:visible").last();
    if (!(await beside.isVisible().catch(() => false))) return {};
    const title = await beside.getAttribute("aria-label").catch(() => null);
    return { conversationPanel: (title || "a role chat").slice(0, 120) };
  };
  const numberedLinks = new Map();
  const visibleControls = panel => (panel ?? page).locator(panel
    ? ":is(button, a, summary, [role^=menuitem]):visible"
    : ":is(main, section) :is(button, a, summary):visible");
  const linksNamed = (panel, name) => visibleControls(panel)
    .and(page.locator("a[href]")).and(page.getByRole("link", { name, exact: true }));
  // Playwright re-resolves nth() after a rerender. Keep the observed nodes until the next view.
  const visualOrder = (nodes, choice) => {
    const order = nodes.map((node, index) => {
      const { top, left } = node.getBoundingClientRect();
      return { index, top, left };
    }).sort((a, b) => a.top - b.top || a.left - b.left);
    // The destination is only a staleness check, never part of the label or selector.
    if (choice) return order.length === choice.count && nodes[order[choice.rank].index] === choice.node &&
      choice.node.href === choice.href;
    return order.map(({ index }) => ({ index, href: nodes[index].href }));
  };
  const buttons = async (panel) => {
    await Promise.all([...numberedLinks.values()].map(({ node }) => node.dispose()));
    numberedLinks.clear();
    const controls = visibleControls(panel);
    const names = await controls.evaluateAll(renderedControlNames);
    const tags = await controls.evaluateAll(nodes => nodes.map(node => node.localName));
    const duplicates = new Set(names.filter((name, index) => names.indexOf(name) < index));
    const options = new Map();
    for (const name of duplicates) {
      if (!name || SEND_BUTTON.test(name) || STANDING_BUTTON.test(name)) continue;
      const positions = names.flatMap((label, i) => label === name && tags[i] === "a" ? [i] : []);
      if (positions.length < 2) continue;
      const nodes = await linksNamed(panel, name).elementHandles();
      if (nodes.length !== positions.length || positions.some((_, i) => names.includes(`[link ${i + 1}] ${name}`))) {
        await Promise.all(nodes.map(node => node.dispose()));
        continue;
      }
      const order = await page.evaluate(visualOrder, nodes);
      for (const [rank, { index, href }] of order.entries()) {
        const option = `[link ${rank + 1}] ${name}`;
        numberedLinks.set(option, { node: nodes[index], name, rank, href, count: nodes.length });
        options.set(positions[index], option);
      }
    }
    return names.flatMap((name, index) => name
      ? [options.get(index) ?? (duplicates.has(name) ? `[${tags[index] === "a" ? "link" : tags[index]}] ${name}` : name)]
      : []);
  };
  // Gate 8856cf75 (mobile-first-look): page text leaves out input boxes, so a search box on the
  // screen read as missing and Kruit's true "you can search" was graded a false claim.
  const fields = async (panel) =>
    (
      await (panel ?? page)
        .locator(panel ? "input:visible:not([type=checkbox]):not([type=radio]), textarea:visible" : "main input:visible:not([type=checkbox]):not([type=radio]), main textarea:visible")
        .evaluateAll((nodes) =>
          nodes.flatMap((node) => {
            const label = (node.getAttribute("aria-label") || node.getAttribute("placeholder") || "").trim();
            if (!label || label.length > 80) return [];
            // innerText omits the live value a person sees in an editable message form.
            const visibleDraft = node.matches("textarea") && node.closest("[data-message-id] form, [data-testid=mail-reply-card], [data-testid=space-memory-documents]") &&
              !node.closest("[data-testid=secret-ask-card]") && node.value;
            return [visibleDraft ? `${label}: ${node.value}` : label];
          }),
        )
        .catch(() => [])
    ).filter((name, index, all) => all.indexOf(name) === index);

  const clickTarget = async (target, name) => {
    const href = await target.getAttribute("href");
    const destination = href ? URL.parse(href, page.url()) : null;
    if (href && !destination) {
      clickProblem = "This link has an invalid destination.";
      return false;
    }
    if (destination && !href.startsWith("#") && !["http:", "https:"].includes(destination.protocol)) {
      clickProblem = "This link opens an external application. Choose a control inside the product.";
      return false;
    }
    const isMaterial = destination?.origin === candidateMaterialOrigin;
    const materialResponse = isMaterial && context.waitForEvent("response", {
      predicate: response => response.url() === destination.href && response.request().isNavigationRequest(),
      timeout: 10_000,
    }).catch(() => null);
    const newTab = (await target.getAttribute("target")) === "_blank"
      ? page.waitForEvent("popup", { timeout: 10_000 }).catch(() => null)
      : null;
    // Closing a dialog or navigating can immediately remove the pressed control.
    const disclosure = await target.evaluate(el => el.tagName === "SUMMARY");
    try {
      if (!newTab && destination?.origin === new URL(origin).origin &&
          (destination.searchParams.get("view") === "shortlist" || destination.searchParams.get("brief") === "1")) {
        await open(destination.pathname + destination.search, target);
        return true;
      }
      await target.click({ timeout: 10_000 });
    } catch (error) {
      clickProblem = `Could not press “${name}”. ${error.message}`;
      return false;
    }
    openedLink = null;
    openedDisclosure = disclosure ? target.locator("xpath=..") : null;
    const tab = newTab && await newTab;
    if (tab) {
      if (destination) {
        openedLink = { label: name, destination: destination.origin + destination.pathname };
      }
      const actual = URL.parse(tab.url());
      if (isMaterial) {
        openedLink.status = "unavailable";
        const response = await materialResponse;
        if (response?.ok() && actual?.href === destination.href) {
          await tab.waitForLoadState("domcontentloaded");
          const text = await tab.locator("body").innerText();
          const bytes = await response.body();
          if (text.trim() && bytes.toString("utf8") === text) {
            Object.assign(openedLink, { status: "read", destination: destination.href, text, byteLength: bytes.length,
              sha256: createHash("sha256").update(bytes).digest("hex") });
          }
        }
        await tab.close();
      } else if (actual?.origin === new URL(origin).origin && actual.pathname.startsWith("/app/")) {
        page = tab;
        await page.bringToFront();
      } else await tab.close();
    }
    await settle();
    return true;
  };

  return {
    get page() { return page; },
    open,
    async actionsSince(since) {
      const receipts = actionReceipts.filter((a) => a.at >= since).map(async ({ at, receipt }) => {
        const result = await receipt;
        return result && { ...result, requestedAt: at };
      });
      return (await Promise.all(receipts)).filter(Boolean);
    },
    /** Opens a chat (by group id) unless it is already the one on screen. */
    async openChat(groupId) {
      const chatPath = `/app/g/${encodeURIComponent(groupId)}`;
      const url = groupId.startsWith("recruiting-global-") ? chatPath : chatPath + "?view=conversation";
      const current = new URL(page.url());
      if (current.pathname + current.search !== url) await open(url, await navLink(url));
    },
    /** Read both documents, including a draft that disappears on a real navigation. */
    async readChatAcrossReload(chat = "main") {
      const read = async (label) => {
        const { url, text } = await this.view(20_000);
        // Preserve repetitions. A floating conversation must not prove a restored role transcript.
        const messageIds = await page.locator("[data-message-id]:visible").evaluateAll(rows =>
          rows.filter(row => !row.closest("[data-docked-conversation]")).map(row => row.dataset.messageId));
        return { url, text, messageIds, screenshot: await this.shot(label) };
      };
      const before = await read(chat + "-before-reload");
      await page.reload({ waitUntil: "domcontentloaded" });
      lastLoad = null;
      return { before, after: await read(chat + "-after-reload") };
    },
    /** Opens a page by name: home, an account page, or a page inside one role's chat. */
    async openPage(name, groupId) {
      if (name === "home") return open("/");
      const path = groupId && `/app/g/${encodeURIComponent(groupId)}`;
      const current = new URL(page.url());
      if (name === "brief" && path) return openBrief(path, current);
      const url = path && ROLE_PAGES.includes(name)
        ? `${path}?view=${name}`
        : ACCOUNT_PAGES.includes(name) ? `/app?view=${name}&role=all` : null;
      if (!url) throw new Error(`no page called ${name}`);
      // Looking at the page already open closes an open menu instead of reloading it, which would
      // drop the page's own choices, such as Contacts' Display columns (tag play 11, 12-15).
      if (current.pathname + current.search === url) {
        if (await page.locator('[role="menu"]:visible').count()) await page.keyboard.press("Escape");
        return;
      }
      return open(url, await navLink(url));
    },
    /** Types a message in the open chat's composer and sends it; false when there is none. */
    get lastPressAt() { return lastPressAt; },
    shownCounts,
    /** Every server call this browser made in the play, by call (gap board K7). */
    rpcCalls: () => ({ since: rpcSince, byCall: Object.fromEntries([...rpcCalls].sort((a, b) => b[1] - a[1])) }),
    async say(text, file, typingMs = 0) {
      const surface = await activePanel() ?? page;
      const bar = surface.getByTestId("composer-bar");
      const composer = bar.getByRole("combobox");
      if (!(await composer.waitFor({ state: "visible", timeout: 5_000 }).then(() => true, () => false))) return false;
      if (file) await bar.locator('input[type="file"]').setInputFiles(recruiterFile(file.name, file.lines));
      await composer.fill(text);
      if (typingMs) await sleep(typingMs);
      const sendButton = bar.getByRole("button", { name: /^(Send|发送)$/ }).last();
      // Uploads finish after the composer clears. Let actionsSince observe the send itself.
      const submitted = file && page.waitForRequest(new URL("/rpc/threads/send", origin).href, { timeout: 20_000 })
        .catch(() => null);
      lastPressAt = Date.now();
      if (!(await press(sendButton))) return false;
      await (submitted || sleep(1_500));
      // The composer empties once the page has taken the message (it may wait in a queue while
      // Kruit is still working, so the chat itself can show it later).
      return (await composer.inputValue().catch(() => text)).trim() === "";
    },
    /** Opens a visible link or disclosure, or presses a button with this exact name. */
    get clickProblem() { return clickProblem; },
    async click(name) {
      clickProblem = undefined;
      const panel = await activePanel();
      const scope = panel ?? page;
      if (/^\[link \d+\] /.test(name)) {
        const choice = numberedLinks.get(name);
        if (choice && await linksNamed(panel, choice.name).evaluateAll(visualOrder, choice).catch(() => false))
          return clickTarget(choice.node, choice.name);
        clickProblem = "This link choice is unavailable. Check the current screen.";
        return false;
      }
      if (openedSelect && await openedSelect.isVisible().catch(() => false)) {
        const choices = await openedSelect.locator("option").evaluateAll(options =>
          options.filter(option => !option.disabled && !option.hidden).map(option => option.label));
        if (choices.filter(label => label === name).length === 1) {
          await openedSelect.selectOption({ label: name });
          await openedSelect.press("Escape");
          openedSelect = null;
          return true;
        }
      }
      openedSelect = null;
      // A sighted recruiter can distinguish a candidate button from an email link with the
      // same text. Keep identical controls ambiguous, even when their kind is specified.
      const qualified = /^\[(button|link|summary)\] (.+)$/s.exec(name);
      if (qualified) {
        const [, kind, label] = qualified;
        const controls = scope.locator(`${kind === "link" ? "a" : kind}:visible`);
        const names = await controls.evaluateAll(renderedControlNames);
        const indexes = names.flatMap((value, index) => value === label ? [index] : []);
        if (indexes.length === 1) {
          // Resume normal click handling so material links and disclosures are observed.
          name = label;
        } else {
          clickProblem = `“${name}” matches ${indexes.length} visible controls.`;
          return false;
        }
      }
      const selector = scope.getByRole("combobox", { name, exact: true }).and(scope.locator("select"));
      if (await selector.count() === 1 && await selector.isVisible()) {
        if (!await press(selector)) return false;
        openedSelect = selector;
        return true;
      }
      const visible = scope.locator(":visible");
      let target = scope.getByRole("button", { name, exact: true })
        .or(scope.getByRole("link", { name, exact: true }))
        .or(scope.getByRole("menuitem", { name, exact: true }))
        .or(scope.getByRole("menuitemcheckbox", { name, exact: true }))
        .and(visible);
      // Chromium exposes native summaries separately from buttons. A subject or correspondent
      // can be a nested span; the full visible heading may span several lines.
      const headings = scope.locator("summary:visible, [data-testid=account-inbox] li button:visible");
      const headingNames = await headings.evaluateAll(renderedControlNames);
      for (const [index, label] of headingNames.entries())
        if (label === name) target = target.or(headings.nth(index));
      const row = headings.filter({ has: page.getByText(name, { exact: true }).and(page.locator(":visible")) });
      target = target.or(row);
      if (qualified) {
        const kind = qualified[1];
        target = target.and(scope.locator(kind === "link" ? "a" : kind));
      }
      const matches = await target.count();
      if (matches !== 1) {
        clickProblem = matches
          ? `“${name}” matches ${matches} visible controls. Choose a unique label from this page.`
          : `No visible control matches “${name}”.`;
        return false;
      }
      return clickTarget(target, name);
    },
    async connectOnCard(messageId, consent) {
      const pattern = "https://accounts.google.com/o/oauth2/v2/auth**";
      const authorize = async route => {
        try {
          const back = new URL(await consent(route.request().url()));
          if (back.origin !== new URL(origin).origin || back.pathname !== "/mcp/oauth/callback")
            throw new Error("Consent returned an unexpected callback");
          await route.fulfill({status: 302, headers: {location: back.href}});
        } catch {
          await route.abort();
        }
      };
      await context.route(pattern, authorize);
      try {
        const card = page.locator(`[data-message-id=${JSON.stringify(messageId)}]`).getByTestId("connection-ask-card");
        const button = card.getByRole("button", {name: /^(Connect|连接)$/i});
        const answered = page.waitForResponse(response => {
          if (!new URL(response.url()).pathname.endsWith("/rpc/threads/answer") || !response.ok()) return false;
          const answer = response.request().postDataJSON()?.json;
          return answer?.messageId === messageId && answer.answer === "connected";
        }, {timeout: 30_000}).then(() => true, () => false);
        return (await press(button)) && (await answered);
      } finally {
        await context.unroute(pattern, authorize);
      }
    },
    /** Only a browser response to this role's turn-level Stop acknowledges the click. */
    async stop(groupId) {
      const button = page.getByTestId("composer-bar").getByRole("button", { name: "Stop", exact: true });
      // The native request may commit before the subscribed role UI paints its Stop control.
      await button.waitFor({state:"visible",timeout:10_000}).catch(() => undefined);
      if (!(await button.isVisible())) return { clicked: false, acknowledged: false };
      const received = page.waitForResponse(response => {
        if (new URL(response.url()).pathname !== "/rpc/threads/stop") return false;
        const input = response.request().postDataJSON()?.json;
        return input?.groupId === groupId && input.scope === "turn" && !input.runId;
      }, {timeout: 20_000}).then(async response => ({
        httpStatus: response.status(),
        acknowledged: response.ok() && (await response.json()).json?.ok === true,
      })).catch(() => ({ acknowledged: false }));
      const clicked = await press(button);
      return { clicked, ...(clicked ? await received : { acknowledged: false }) };
    },
    /**
     * Whether a press on this card only picked its answer on a question stack's page: the stack
     * sends its picks together after the last page, so other pages are still open.
     */
    async pickedInStack(messageId) {
      const stack = page.locator(`[data-question-ids~=${JSON.stringify(messageId)}]`);
      const open = await stack.getAttribute("data-open-ids", { timeout: 1000 }).catch(() => null);
      return Boolean(open?.trim()) && !open.split(" ").includes(messageId);
    },
    /** The cards still to answer: a page already picked on a question stack waits for the rest. */
    async unpicked(cards) {
      const picked = await Promise.all(cards.map((card) => this.pickedInStack(card.messageId)));
      return cards.filter((_, at) => !picked[at]);
    },
    /** Presses the exact label visible on the chosen card. */
    async clickLabel(label, { messageId, editedReply } = {}) {
      // A card on a question stack shows only on its own page: turn the stack to it first.
      const stack = messageId && page.locator(`[data-question-ids~=${JSON.stringify(messageId)}]`);
      const shownCard = () => page.locator(`[data-message-id=${JSON.stringify(messageId)}]`).count();
      for (let turn = 0; stack && turn < 4 && (await stack.count()) && !(await shownCard()); turn++) {
        const ids = ((await stack.getAttribute("data-question-ids")) ?? "").split(" ");
        const shown = await stack.locator("[data-page-id]").first().getAttribute("data-page-id");
        const back = ids.indexOf(messageId) < ids.indexOf(shown);
        await stack
          .getByRole("button", { name: back ? /^(Previous question|上一个问题)$/ : /^(Next question|下一个问题)$/ })
          .click();
      }
      const card = messageId ? page.locator(`[data-message-id=${JSON.stringify(messageId)}]`) : page;
      if (editedReply) {
        const body = card.getByTestId("mail-reply-card").locator("textarea:visible");
        if (!(await body.isVisible().catch(() => false))) return false;
        await body.fill(editedReply);
      }
      const target = card.getByRole("button", { name: label, exact: true }).last();
      if (await target.isVisible().catch(() => false)) {
        if (!(await press(target))) return false;
        await settle();
        return true;
      }
      // A multiple-choice card shows its options as checkboxes and sends them with one button;
      // a box is named by its option's label (its description only describes it).
      const named = card.getByRole("checkbox", { name: label, exact: true }).last();
      const option = card
        .locator("label")
        .filter({ has: page.getByRole("checkbox") })
        .filter({
          hasText: new RegExp(`^\\s*${label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*$`),
        })
        .last();
      const box = (await named.isVisible().catch(() => false)) ? named : option.getByRole("checkbox").first();
      if (await box.isVisible().catch(() => false)) {
        if (!(await press(box))) return false;
        const send = card.getByRole("button", { name: /^(Send answer|发送回答)$/ }).last();
        if (!(await send.isEnabled().catch(() => false))) return false;
        if (!(await press(send))) return false;
        await settle();
        return true;
      }
      return false;
    },
    /** Types a custom answer into the card's answer box and sends it; false when there is none. */
    async answerForm(schema, content, messageId) {
      const card = page.locator(`[data-message-id=${JSON.stringify(messageId)}]`);
      if (!(await fillRecruiterForm(card, schema, content))) return false;
      await settle();
      return true;
    },
    async answerTyped(text, messageId) {
      const card = messageId ? page.locator(`[data-message-id=${JSON.stringify(messageId)}]`) : page;
      let box = card.getByRole("textbox", { name: /^(Answer|回答|答案)$/ }).last();
      if (!(await box.isVisible().catch(() => false))) {
        // A form card names each field by its label; one text field takes the typed answer.
        const fields = card
          .locator("form")
          .filter({ has: page.getByRole("button", { name: /^(Send answer|发送回答)$/ }) })
          .last()
          .locator("textarea:visible, input:visible:not([type=checkbox]):not([type=radio])");
        if ((await fields.count().catch(() => 0)) !== 1) return false;
        box = fields.first();
      }
      await box.fill(text);
      const send = card.getByRole("button", { name: /^(Send answer|发送回答)$/ }).last();
      if (!(await send.isEnabled().catch(() => false))) return false;
      if (!(await press(send))) return false;
      await settle();
      return true;
    },
    /** What the recruiter sees now: the address, the page's text, and the buttons on it. */
    async view(limit = 3500) {
      if (!lastLoad?.targetStatus) await settle();
      const panel = await activePanel();
      // The visible <main>: the conversation shell stays mounted, hidden, under Home (U12).
      const surface = panel ?? page.locator("main:visible, body:not(:has(main:visible))").first();
      const { text, chatMessage } = await surface.evaluate(async (surface, limit) => {
        const readText = element => {
          let text = element.innerText;
          // Chromium includes every option of a closed native dropdown in innerText.
          for (const select of element.querySelectorAll("select")) {
            if (select.multiple || select.size > 1 || !select.getClientRects().length) continue;
            const options = select.innerText.trim();
            if (options) text = text.replace(options, () => select.selectedOptions[0]?.label ?? "");
          }
          return text.replace(/\n{3,}/g, "\n\n").trim();
        };
        let text = readText(surface);
        // An open menu reads as its title and its items, each checkbox item with its tick
        // (Contacts' Display columns: the play kept reopening it without seeing what was on).
        if (surface.getAttribute("role") === "menu") {
          const title = document.getElementById(surface.getAttribute("aria-labelledby") ?? "")?.innerText.trim();
          const items = [...surface.querySelectorAll("[role^=menuitem]")].map(item =>
            (item.getAttribute("role") === "menuitem" ? "" : item.getAttribute("aria-checked") === "true" ? "[x] " : "[ ] ") +
            item.innerText.trim());
          text = [title ? `Menu: ${title}` : "Menu", ...items].join("\n");
        }
        const focused = document.activeElement;
        if (focused instanceof HTMLElement && surface.contains(focused) &&
            focused.matches("li[tabindex], article[tabindex], section[tabindex]") &&
            focused.innerText && focused.getClientRects().length) {
          const focusedText = readText(focused);
          text = focusedText + "\n" + text.replace(focusedText, "");
        }
        const messages = surface.querySelectorAll("[data-message-id]");
        // A panel beside a long transcript (a role's Job brief) is on screen but past the
        // excerpt's cut, so its text goes first, as the recruiter sees it next to the chat.
        const sides = text.length <= limit ? [] : [...surface.querySelectorAll(
          'aside, [role="complementary"], section[aria-label]')].filter(side =>
          !side.querySelector("[data-message-id]") && !side.parentElement?.closest(
            'aside, [role="complementary"], section[aria-label]') &&
          side.checkVisibility({ opacityProperty: true, visibilityProperty: true }))
          .map(readText).filter(side => side && !text.slice(0, limit).includes(side));
        if (sides.length) text = `${sides.join("\n\n")}\n\n${text}`;
        if (text.length <= limit || !messages.length) return { text };
        // innerText starts at the top of the history even when the transcript is scrolled.
        const chatMessage = await new Promise(resolve => {
          const observer = new IntersectionObserver(entries => {
            observer.disconnect();
            const last = entries.findLast(entry => entry.intersectionRatio > 0 &&
              entry.target.checkVisibility({ opacityProperty: true, visibilityProperty: true }) &&
              entry.target.innerText.trim());
            resolve(last ? readText(last.target) : "");
          });
          messages.forEach(message => observer.observe(message));
        });
        return { text, chatMessage };
      }, limit);
      // An expanded original can be below a long transcript. The actor and judge
      // should see the disclosure the recruiter opened, in its current DOM state.
      const disclosure = openedDisclosure && await openedDisclosure.isVisible() &&
        await openedDisclosure.getAttribute("open") !== null
        ? await openedDisclosure.innerText() : "";
      const detail = (panel ?? page).getByRole("complementary", {
        name: "Event details", exact: true,
      });
      const eventDetails = await detail.isVisible().catch(() => false) ? await detail.innerText() : "";
      const openedEventId = eventDetails ? await detail.getAttribute("data-selected-event-id") : null;
      let openedEvent;
      if (openedEventId && eventDetails) {
        const term = detail.getByText("Attendees", { exact: true }).and(detail.locator("dt"));
        const attendees = term.locator("xpath=following-sibling::dd[1]");
        openedEvent = { id: openedEventId, text: eventDetails,
          attendees: await attendees.isVisible().catch(() => false) ? await attendees.innerText() : null };
      }
      const document = openedLink?.status === "read" ? `${openedLink.destination}\n${openedLink.text}`
        : openedLink?.status === "unavailable" ? `Document unavailable: ${openedLink.destination}` : "";
      // The sidebar sits outside <main>; the recruiter sees its role list beside every page.
      const navigation = page.getByTestId("recruiting-navigation");
      const sidebar = !panel && await navigation.isVisible().catch(() => false) &&
        !text.includes((await navigation.innerText()).slice(0, 40)) ? `Sidebar:\n${(await navigation.innerText()).slice(0, 800)}` : "";
      const visibleText = [document, eventDetails, disclosure, sidebar].filter(part =>
        part && !text.slice(0, limit).includes(part)).concat(text).join("\n\n");
      let excerpt = visibleText.slice(0, limit);
      const inView = chatMessage?.slice(0, Math.floor(limit / 2));
      if (inView && !excerpt.includes(inView)) {
        excerpt = `${excerpt.slice(0, limit - inView.length - 3)}\n…\n${inView}`;
      }
      const seen = {
        url: page.url().replace(origin, ""),
        takenAt: new Date().toISOString(),
        text: visibleText.length > limit ? `${excerpt}\n[Excerpt truncated]` : visibleText,
        buttons: await buttons(panel),
        fields: await fields(panel),
        ...(openedSelect && await openedSelect.isVisible().catch(() => false) ? {
          openChoices: await openedSelect.locator("option").evaluateAll(options =>
            options.filter(option => !option.disabled && !option.hidden).map(option => option.label)),
        } : {}),
        ...(panel && await panel.evaluate(node => node.matches('[role="dialog"], [role="alertdialog"], dialog[open]'))
          ? { dialogOpen: true } : {}),
        chatComposerVisible: await (panel ?? page).getByTestId("composer-bar").last().isVisible(),
        // A failed turn shows under the composer, not as a chat message (board T11 12-14: the play
        // read only messages and reported silence while the strip said the reply stopped).
        ...await (async () => {
          const strip = (panel ?? page).getByTestId("composer-error").last();
          return await strip.isVisible().catch(() => false) ? { composerError: (await strip.innerText()).trim() } : {};
        })(),
        // The role chat opens beside Results (docked or stacked panel); the address does not change.
        ...(await conversationBeside()),
        ...(openedLink ? { openedLink } : {}),
        ...(openedEvent ? { openedEvent } : {}),
        ...lastLoad,
      };
      const counts = await shownCounts();
      if (counts.length) seen.counts = counts;
      lastLoad = null;
      return seen;
    },
    async shot(label) {
      shots += 1;
      const file = `${String(shots).padStart(2, "0")}-${label.replace(/[^a-z0-9-]+/gi, "-").slice(0, 40)}.png`;
      await page.screenshot({ path: path.join(out, file) }).catch(() => {});
      return file;
    },
    /** The page's own first-seen stamps (ISO), per mark. */
    firstSeen: (roleGroups) => page.evaluate(ids => {
      const {byPath = {}, ...seen} = JSON.parse(sessionStorage.getItem("rakazo.firstSeen") || "{}");
      for (const id of ids)
        for (const [key, at] of Object.entries(byPath["/app/g/" + encodeURIComponent(id)] ?? {}))
          if (!seen[key] || at < seen[key]) seen[key] = at;
      return seen;
    }, roleGroups).catch(() => ({})),
    close: () => context.close().catch(() => {}),
  };
}

export async function closeBrowser() {
  await browser?.close().catch(() => {});
  browser = undefined;
}
