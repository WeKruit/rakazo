#!/usr/bin/env node
// Browser checks for bugs that were fixed and came back, run on the test environment after each
// deploy. Each check signs in as the test account and looks at the page a recruiter sees:
//
//   ids        Home and Contacts show no raw internal IDs ("YaUqUV" chips), supplier names or
//              internal tool names.
//   multi      A multi-select question card from Kruit takes several picks before it is sent. It
//              runs on a new account each time, so no card an earlier check left open in the shared
//              Kruit chat takes its request (gate 5e7c736 answered a waiting team-name card).
//   people     Kruit lists people in the LinkedIn format the role teams use, itself rather than
//              through the role team.
//   aftercard  A request typed right after answering a card is answered too, not skipped or
//              called "already listed".
//   title      A new role's title replaces "New role" once the JD names the role.
//   greeting   A greeting in a role team with no role saves no role, asks no role question,
//              and the next unrelated message starts no people search.
//   onemail    One request to Kruit for an email reply shows one Send card, not two, in the
//              role's chat or Kruit's. The card
//              and any left by an earlier run are discarded, pass or fail; nothing is sent.
//   overlap    Nothing on the main pages is drawn over a control or text, on desktop and phone,
//              with a candidate profile open beside the list, and scrolled to the end the corner
//              dock covers no last line, button or the composer. Read-only.
//   twochats   Kruit with no role open shows one chat; a role's chat shows Kruit beside it, and
//              each pane says which conversation it is. Read-only.
//   dock       The corner logo follows a mouse drag at once, can be dragged again straight
//              away, and keeps its place after a reload.
//
//   RAKAZO_ORIGIN=<test origin> RAKAZO_EMAIL=… RAKAZO_PASSWORD=… \
//     node infra/acceptance/ui-regressions.mjs [--only ids,multi] [--out <dir>]
//
// Writes to Kruit and creates two role chats with messages marked 「测试固定 · 」, which it deletes
// again; never runs against production (the regression harness passes --staging). Exit 0 only when
// every check passes. Prints no credentials.
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { coveredElements, rawIds, SUPPLIER, TOOL_NAME } from "./ui-regressions-checks.mjs";

const { chromium } = createRequire(import.meta.url)("playwright");
const args = process.argv.slice(2);
const option = (name) => {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : undefined;
};
const ORIGIN = (process.env.RAKAZO_ORIGIN ?? process.env.RAKAZO_URL ?? "").replace(/\/$/, "");
const { RAKAZO_EMAIL: EMAIL, RAKAZO_PASSWORD: PASSWORD } = process.env;
if (!ORIGIN || !EMAIL || !PASSWORD) {
  console.error("Set RAKAZO_ORIGIN, RAKAZO_EMAIL and RAKAZO_PASSWORD");
  process.exit(2);
}
const OUT = option("--out") ?? `ui-regressions-${Date.now()}`;
fs.mkdirSync(OUT, { recursive: true });
const ONLY = option("--only")?.split(",");
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const FIXTURE_MARK = "测试固定 · ";
// Each run asks something new: Kruit rightly refuses to send the same card twice.
const tag = `T${Date.now().toString(36).slice(-5)}`;

const browser = await chromium.launch();
// Reuse the release's saved sign-in: every deploy and thread signing in again hits the auth limit.
const SESSION_FILE = process.env.RAKAZO_SESSION_FILE;
const context = await browser.newContext({
  viewport: { width: 1440, height: 900 },
  ...(SESSION_FILE && fs.existsSync(SESSION_FILE) ? { storageState: SESSION_FILE } : {}),
});
const results = [];
async function check(name, body) {
  if (ONLY && !ONLY.includes(name)) return;
  const failures = [];
  const started = Date.now();
  const page = await context.newPage();
  let notRun;
  try {
    const outcome = await body(page, failures);
    if (typeof outcome === "string") notRun = outcome;
  } catch (error) {
    failures.push(`error: ${error.message.split("\n")[0]}`);
  }
  if (failures.length || notRun)
    await page.screenshot({ path: path.join(OUT, `${name}.png`), fullPage: false }).catch(() => {});
  await page.close();
  const seconds = Math.round((Date.now() - started) / 1000);
  const pass = !failures.length && !notRun;
  results.push({ name, pass, seconds, failures, ...(notRun && { notRun }) });
  console.log(
    `${failures.length ? "FAIL" : notRun ? "NOT RUN" : "PASS"} ${name} (${seconds} s)${notRun ? `\n  - ${notRun}` : ""}${failures.map((f) => `\n  - ${f}`).join("")}`,
  );
}

async function rpc(route, json, signedIn = context) {
  // A read that failed on the server side is safe to ask again; a write is not.
  const read = /\/(get|messages|page|list)$/.test(route);
  for (let attempt = 0; ; attempt += 1) {
    const response = await signedIn.request.post(`${ORIGIN}/rpc/${route}`, {
      headers: { "content-type": "application/json", origin: ORIGIN },
      data: { json },
      failOnStatusCode: false,
    });
    if (response.ok()) return (await response.json()).json;
    if (!read || attempt >= 4 || response.status() < 500)
      throw new Error(`${route} ${response.status()}`);
    await sleep(5_000);
  }
}
async function groups() {
  const all = [];
  for (let offset = 0; offset !== null && offset !== undefined; ) {
    const page = await rpc("groups/page", { offset, archived: false });
    all.push(...page.items);
    offset = page.nextOffset;
  }
  return all;
}
const textOf = (message) =>
  (message.blocks ?? []).map((block) => block.text ?? block.question ?? "").join("\n");
async function messages(groupId, signedIn = context) {
  return (
    (await rpc("threads/messages", { groupId, includePeerRuns: true }, signedIn)).messages ?? []
  );
}
/** Sends to a chat and waits until `until(newBotMessages)` holds; returns those messages. */
async function ask(groupId, text, until, limitMs = 3 * 60_000, signedIn = context) {
  const before = new Set((await messages(groupId, signedIn)).map((message) => message.id));
  await rpc("threads/send", { groupId, addressing: "coordinator", text }, signedIn);
  const end = Date.now() + limitMs;
  let replies = [];
  while (Date.now() < end) {
    await sleep(3_000);
    replies = (await messages(groupId, signedIn).catch(() => [])).filter(
      (message) => !before.has(message.id) && message.role !== "user",
    );
    if (until(replies)) break;
  }
  return replies;
}

let signedIn =
  (
    await context.request.post(`${ORIGIN}/rpc/me`, {
      headers: { "content-type": "application/json", origin: ORIGIN },
      data: "{}",
      failOnStatusCode: false,
    })
  ).status() === 200;
for (const wait of signedIn ? [] : [0, 60_000]) {
  await sleep(wait);
  const response = await context.request.post(`${ORIGIN}/api/auth/sign-in/email`, {
    headers: { origin: ORIGIN },
    data: { email: EMAIL, password: PASSWORD },
    failOnStatusCode: false,
  });
  if (response.status() === 200) {
    signedIn = true;
    if (SESSION_FILE) await context.storageState({ path: SESSION_FILE });
    break;
  }
  if (response.status() !== 429) break;
}
if (!signedIn) {
  console.log("SKIP could not sign in");
  await browser.close();
  process.exit(3);
}

const all = await groups();
const kruit = all.find((group) => group.name === "Kruit");
/** How many people a role chat has saved; 0 when it has no saved role. */
async function savedPeople(group) {
  const threadId = (await rpc("groups/get", { groupId: group.id }).catch(() => null))?.threadId;
  if (!threadId) return 0;
  return (
    (
      await rpc("recruiting/roleCandidates", { groupId: group.id, threadId, limit: 1 }).catch(
        () => null,
      )
    )?.total ?? 0
  );
}
// The checks ask for saved people, so the fixture is the test role with the most of them, never one
// picked by age (gates 81f351ca–fe03590f picked an old email-test role that was never searched).
let fixtureRole = all.find((group) => group.name === process.env.RAKAZO_PEOPLE_ROLE);
if (!fixtureRole) {
  let most = 0;
  for (const group of all.filter((item) => item.name.startsWith(FIXTURE_MARK))) {
    const people = await savedPeople(group);
    if (people > most) [most, fixtureRole] = [people, group];
  }
}

/**
 * A new account signed in in its own browser context, with its Kruit chat: the way the memory
 * check starts (#2047), so nothing an earlier check or run left in a shared chat answers for it.
 */
/** Deletes the signed-in account with everything it made: it exists only for one check. */
async function deleteAccount(context, password) {
  const response = await context.request.post(`${ORIGIN}/api/auth/delete-user`, {
    headers: { origin: ORIGIN },
    data: { password },
    failOnStatusCode: false,
  });
  if (!response.ok()) console.log(`test account not deleted: delete-user ${response.status()}`);
}
async function freshAccount() {
  const email = `kruit-sim-ui-${Date.now()}-${Math.random().toString(36).slice(2, 6)}@example.com`;
  const password = `Sim-${crypto.randomUUID()}`;
  await rpc("deployment/createAccount", { email, name: "Alex Morgan", password });
  const own = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const response = await own.request.post(`${ORIGIN}/api/auth/sign-in/email`, {
    headers: { origin: ORIGIN },
    data: { email, password },
    failOnStatusCode: false,
  });
  if (response.status() !== 200) throw new Error(`the new account's sign-in ${response.status()}`);
  for (const end = Date.now() + 60_000; Date.now() < end; await sleep(3_000)) {
    const page = await rpc("groups/page", { offset: 0, archived: false }, own);
    const chat = page.items.find((group) => group.id.startsWith("recruiting-global-"));
    if (chat) return { context: own, kruit: chat, password };
  }
  await deleteAccount(own, password);
  await own.close();
  throw new Error("the new account has no Kruit chat within 60 s");
}

try {
  await check("ids", async (page, failures) => {
    for (const [label, url] of [
      ["Home", "/"],
      ["Contacts", "/app?view=contacts&role=all"],
    ]) {
      await page.goto(`${ORIGIN}${url}`);
      await page.waitForLoadState("networkidle", { timeout: 30_000 }).catch(() => {});
      await sleep(2_000);
      const chips = await page
        .locator('main button, main a, main [data-slot="badge"], main [role="option"]')
        .allInnerTexts();
      const ids = rawIds(chips);
      if (ids.length) failures.push(`${label} shows raw IDs: ${ids.slice(0, 5).join(", ")}`);
      const text = await page.locator("body").innerText();
      const supplier = text.match(SUPPLIER)?.[0];
      if (supplier) failures.push(`${label} shows supplier name "${supplier}"`);
      const tool = text.match(TOOL_NAME)?.[0];
      if (tool) failures.push(`${label} shows internal tool name "${tool}"`);
    }
  });

  await check("multi", async (_shared, failures) => {
    const own = await freshAccount();
    try {
      await multiCase(own, failures);
    } finally {
      await deleteAccount(own.context, own.password);
      await own.context.close();
    }
  });
  async function multiCase({ context: signedIn, kruit }, failures) {
    const page = await signedIn.newPage();
    const replies = await ask(
      kruit.id,
      `测试 ${tag}：请只发一张可以多选的问题卡片问我测试岗位 ${tag} 接受哪些城市，问题里写上 ${tag}，选项 Atlanta、Dallas、Houston、Chicago。不要做别的事。`,
      (items) => items.some((message) => message.blocks?.some((block) => block.kind === "ask")),
      2 * 60_000,
      signedIn,
    );
    const card = replies
      .flatMap((message) => message.blocks ?? [])
      .find((block) => block.kind === "ask");
    if (!card) return failures.push("Kruit sent no question card within 2 min");
    if (!card.multiple) failures.push("the card was sent as single-choice (multiple is off)");
    await page.goto(`${ORIGIN}/app/g/${kruit.id}`);
    // This run's card: the newest one with checkboxes and a send button.
    const cardBox = page
      .locator("div")
      .filter({ has: page.getByRole("checkbox") })
      .filter({ has: page.getByRole("button", { name: /^(Send answer|Submit|Send|提交|发送)$/ }) })
      .filter({ hasText: tag })
      .last();
    const boxes = cardBox.getByRole("checkbox");
    await boxes
      .first()
      .waitFor({ timeout: 20_000 })
      .catch(() => {});
    const count = await boxes.count();
    if (count < 2) return failures.push(`the card shows ${count} checkboxes, not one per option`);
    // Two picks, then send: the first click must not submit the card on its own.
    await boxes.nth(0).click();
    await sleep(1_500);
    if (!(await boxes.nth(1).isEnabled()))
      return failures.push("the first click submitted the card");
    await boxes.nth(1).click();
    await cardBox.getByRole("button", { name: /^(Send answer|Submit|Send|提交|发送)$/ }).click();
    await sleep(3_000);
    const answer = (await messages(kruit.id, signedIn))
      .filter((message) => message.role === "user")
      .at(-1);
    const picked = textOf(answer ?? {});
    if (!(/Atlanta|Dallas|Houston|Chicago/.test(picked) && /[,，、;；]|\band\b/.test(picked)))
      failures.push(`the sent answer does not hold two picks: "${picked.slice(0, 80)}"`);
    // A failed check's screenshot is of the shared page; this one shows the new account's.
    if (failures.length)
      await page.screenshot({ path: path.join(OUT, "multi-own.png") }).catch(() => {});
  }

  await check("people", async (_page, failures) => {
    if (!kruit) return failures.push("no Kruit chat on this account");
    if (!fixtureRole) return failures.push(`no ${FIXTURE_MARK}role on this account`);
    const linked = (items) =>
      items.reduce(
        (n, message) => n + (textOf(message).match(/linkedin\.com\/in\//g)?.length ?? 0),
        0,
      );
    const replies = await ask(
      kruit.id,
      // The pass counts LinkedIn links, so the request asks for them (as aftercard, #1801).
      `列出「${fixtureRole.name}」这个岗位里保存的任意 3 个候选人和他们的 LinkedIn 链接。`,
      (items) => linked(items) >= 3,
    );
    // Kruit reads saved people itself; handing the read to the role team is slow and often silent.
    if (
      replies.some((message) => message.blocks?.some((block) => block.kind === "bot_message_sent"))
    )
      failures.push("Kruit handed the people read to a role team instead of listing them");
    if (linked(replies) < 3)
      failures.push(
        `Kruit's answer lists ${linked(replies)} LinkedIn profiles, not 3: "${replies.map(textOf).join(" ").slice(0, 160)}"`,
      );
  });

  await check("aftercard", async (page, failures) => {
    if (!kruit) return failures.push("no Kruit chat on this account");
    if (!fixtureRole) return failures.push(`no ${FIXTURE_MARK}role on this account`);
    // An earlier card still waiting would take this check's messages as its answer.
    await rpc("threads/stop", { groupId: kruit.id, scope: "all" }).catch(() => {});
    const cardTag = `${tag}c`;
    const replies = await ask(
      kruit.id,
      `测试 ${cardTag}：请只发一张单选问题卡片问我测试岗位 ${cardTag} 在哪个城市，问题里写上 ${cardTag}，选项 Atlanta、Dallas。不要做别的事。`,
      (items) => items.some((message) => message.blocks?.some((block) => block.kind === "ask")),
      2 * 60_000,
    );
    if (!replies.some((message) => message.blocks?.some((block) => block.kind === "ask")))
      return failures.push("Kruit sent no question card within 2 min");
    await page.goto(`${ORIGIN}/app/g/${kruit.id}`);
    const dallas = page
      .locator("div")
      .filter({ has: page.getByRole("button", { name: "Dallas", exact: true }) })
      .filter({ hasText: cardTag })
      .last()
      .getByRole("button", { name: "Dallas", exact: true });
    if (
      !(await dallas.waitFor({ timeout: 30_000 }).then(
        () => true,
        () => false,
      ))
    ) {
      await rpc("threads/stop", { groupId: kruit.id, scope: "all" }).catch(() => {});
      return failures.push("the question card did not show on the page within 30 s");
    }
    // Kruit has no role: opening it shows the conversation, not an empty role page.
    if (await page.getByText("No role linked", { exact: true }).isVisible())
      failures.push('opening Kruit shows "No role linked"');
    const composer = page.locator('fieldset[aria-label="Message composer"] textarea').first();
    await composer.waitFor({ timeout: 20_000 });
    // The request goes in while the card answer's reply is still being written.
    // The pass counts LinkedIn links, so the request asks for them (gate 42cc9f8f: three saved
    // people were listed with grades and no links, and the check failed a correct answer).
    const request = `列出「${fixtureRole.name}」这个岗位里保存的任意 3 个候选人和他们的 LinkedIn 链接。`;
    // The thread finishes painting first; a click on a card that is re-rendering is lost.
    await page.waitForLoadState("networkidle", { timeout: 15_000 }).catch(() => {});
    await sleep(2_000);
    const lastSeq = Math.max(0, ...(await messages(kruit.id)).map((message) => message.seq));
    // A slow answer call, as right after a deploy: the typed request must still go after it.
    await page.route("**/rpc/threads/answer", async (route) => {
      await sleep(3_000);
      await route.continue();
    });
    // Whether the click reached the server, and how it answered.
    const answerCalls = [];
    page.on("response", (response) => {
      if (!response.url().includes("/rpc/threads/answer")) return;
      answerCalls.push(response.status());
      if (response.status() !== 200)
        void response
          .text()
          .then((body) =>
            console.log(
              `  answer ${response.status()}: ${response.request().postData()} -> ${body}`,
            ),
          );
    });
    await dallas.click();
    // Once the answer is in; a message sent before it would answer the card instead.
    if (
      !(await dallas.waitFor({ state: "detached", timeout: 10_000 }).then(
        () => true,
        () => false,
      ))
    ) {
      await rpc("threads/stop", { groupId: kruit.id, scope: "all" }).catch(() => {});
      return failures.push("clicking the card's answer did not send it within 10 s");
    }
    await composer.fill(request);
    await composer.press("Enter");
    let after = [];
    for (let end = Date.now() + 3 * 60_000; Date.now() < end; await sleep(3_000)) {
      const all = await messages(kruit.id).catch(() => []);
      // This run's request, not the same words from an earlier run.
      const sent = all.find(
        (message) =>
          message.seq > lastSeq && message.role === "user" && textOf(message) === request,
      );
      after = sent
        ? all.filter((message) => message.role !== "user" && message.seq > sent.seq)
        : [];
      const links = after.reduce(
        (n, message) => n + (textOf(message).match(/linkedin\.com\/in\//g)?.length ?? 0),
        0,
      );
      if (links >= 3) break;
    }
    const answered = (await messages(kruit.id)).some(
      (message) => message.seq > lastSeq && message.role === "user" && textOf(message) === "Dallas",
    );
    if (!answered)
      failures.push(
        `the card answer was not recorded before the request (answer calls: ${answerCalls.join(",") || "none"})`,
      );
    const text = after.map(textOf).join(" ");
    if ((text.match(/linkedin\.com\/in\//g)?.length ?? 0) < 3)
      failures.push(
        `the request sent right after the card was not answered: "${text.slice(0, 160)}"`,
      );
    await page.screenshot({ path: path.join(OUT, "aftercard.png") }).catch(() => {});
  });

  await check("onemail", async (page, failures) => {
    if (!kruit) return failures.push("no Kruit chat on this account");
    const roleName = `${FIXTURE_MARK}Agent 工程师 5`;
    const role = all.find((group) => group.name === roleName);
    if (!role) return failures.push(`no ${roleName} chat on this account`);
    // The only address real test email may go to.
    const to = "noah-scheduling@mail.grokbot.com";
    const mailTag = `${tag}m`;
    // A role's card is also shown in Kruit's chat as a copy that answers the original
    // (answerTarget); gate 5eba6751 counted that copy as a second card. Only originals count.
    const tagged = (items) =>
      items.flatMap((message) =>
        (message.blocks ?? []).filter(
          (block) =>
            block.kind === "ask" && !block.answerTarget && block.mailReply?.body?.includes(mailTag),
        ),
      );
    // The card may be in the role's chat or in Kruit's, where the recruiter asked: Kruit does the
    // reply itself when the role team is not needed. One card in either is a pass.
    const both = async () =>
      (
        await Promise.all(
          [role.id, kruit.id].map(async (groupId) =>
            (await messages(groupId)).map((message) => ({ ...message, groupId })),
          ),
        )
      ).flat();
    const cards = async () => tagged(await both().catch(() => []));
    // A read that fails while staging restarts is not zero cards: wait for the chat to answer.
    const recount = async () => {
      for (let end = Date.now() + 3 * 60_000; ; await sleep(10_000)) {
        try {
          return tagged(await both());
        } catch (error) {
          if (Date.now() > end) throw new Error(`could not read the role chat: ${error.message}`);
        }
      }
    };
    // Discards, without sending, every waiting reply card whose body matches: a card left by an
    // earlier run makes Kruit rightly refuse a second card for the same email.
    const discard = async (match) => {
      for (const message of await both().catch(() => []))
        for (const block of message.blocks ?? [])
          if (
            block.kind === "ask" &&
            (!block.status || block.status === "pending") &&
            message.runId &&
            match.test(block.mailReply?.body ?? "")
          )
            await rpc("threads/answer", {
              groupId: message.groupId,
              runId: message.runId,
              messageId: message.id,
              answer: "deny",
            }).catch(() => {});
    };
    await discard(/Regression check \S+m\. Test note/);
    try {
      await sendAndCount();
    } finally {
      await discard(new RegExp(`Regression check ${mailTag}\\.`));
    }
    async function sendAndCount() {
      await rpc("threads/send", {
        groupId: kruit.id,
        addressing: "coordinator",
        text: `在「${roleName}」里，回复 ${to} 那封邮件（同一个线程），正文只写：\nRegression check ${mailTag}. Test note, no action needed.\n只发给这个测试邮箱。`,
      });
      let found = [];
      for (let end = Date.now() + 5 * 60_000; Date.now() < end && !found.length; await sleep(5_000))
        found = await cards();
      if (!found.length) return failures.push("no Send card for the reply within 5 min");
      // The duplicate came from a second run about 1.5 min after the first card.
      await sleep(150_000);
      found = await recount();
      if (found.length !== 1) failures.push(`${found.length} Send cards for one email, not 1`);
      for (let attempt = 0; attempt < 12; attempt += 1, await sleep(10_000)) {
        await page.goto(`${ORIGIN}/app/g/${role.id}`).catch(() => {});
        if (
          !/no upstreams available/.test(
            await page
              .locator("body")
              .innerText()
              .catch(() => ""),
          )
        )
          break;
      }
      await page.waitForLoadState("networkidle", { timeout: 15_000 }).catch(() => {});
      await sleep(3_000);
      // The screenshot shows this run's card, not older ones above it.
      await page.evaluate((mark) => {
        const area = [...document.querySelectorAll("textarea")].find((item) =>
          item.value.includes(mark),
        );
        area?.scrollIntoView({ block: "center" });
      }, mailTag);
      await sleep(1_000);
      await page.screenshot({ path: path.join(OUT, "onemail.png") }).catch(() => {});
    }
  });

  await check("twochats", async (page, failures) => {
    if (!kruit) return failures.push("no Kruit chat on this account");
    if (!fixtureRole) return failures.push("no 测试固定 role chat on this account");
    const docked = page.locator("section[data-docked-conversation]");
    await page.goto(`${ORIGIN}/app/g/${kruit.id}?view=conversation`);
    await page.waitForLoadState("networkidle", { timeout: 15_000 }).catch(() => {});
    await sleep(2_000);
    if (await docked.count()) failures.push("Kruit with no role open shows a second chat");
    await page.screenshot({ path: path.join(OUT, "twochats-kruit.png") }).catch(() => {});
    await page.goto(`${ORIGIN}/app/g/${fixtureRole.id}?view=conversation`);
    await page.waitForLoadState("networkidle", { timeout: 15_000 }).catch(() => {});
    await sleep(3_000);
    if (!(await docked.isVisible())) failures.push("a role's chat shows no Kruit chat beside it");
    else {
      const label = (await docked.locator("header").innerText()).replace(/\s+/g, " ");
      if (!/Kruit/.test(label) || !/(All roles|全部岗位)/.test(label))
        failures.push(`the Kruit pane is not labelled Kruit · All roles: "${label}"`);
    }
    const roleHeader = (await page.locator("main .hire-pane-header").first().innerText()).replace(
      /\s+/g,
      " ",
    );
    if (
      !/(Role conversation|岗位对话)/.test(roleHeader) ||
      !roleHeader.includes(fixtureRole.name.slice(0, 8))
    )
      failures.push(`the role chat is not labelled with its role: "${roleHeader.slice(0, 120)}"`);
    await page.screenshot({ path: path.join(OUT, "twochats-role.png") }).catch(() => {});
  });

  await check("title", async (page, failures) => {
    const before = new Set(all.map((group) => group.id));
    await page.goto(`${ORIGIN}/`);
    await page
      .getByRole("button", { name: /^New role$/i })
      .first()
      .click();
    const title = `${FIXTURE_MARK}仓库主管 ${new Date().toISOString().slice(5, 16)}`;
    const jd = `${title}\n地点：Dallas，现场办公。要求：3 年以上仓库主管经验，带过 20 人以上的团队。`;
    const box = page.getByRole("textbox", { name: "Job description", exact: true });
    await box.waitFor({ timeout: 20_000 });
    await box.fill(jd);
    await page.getByRole("button", { name: "Continue", exact: true }).click();
    // The form posts the JD to the main chat as the recruiter's message; Kruit opens the role
    // from it (new_role), so the role this check made is the one new conversation.
    let created;
    for (let end = Date.now() + 150_000; Date.now() < end; await sleep(3_000)) {
      const now = await groups().catch(() => []);
      created = now.find((group) => !before.has(group.id));
      if (created && !/^new role$/i.test(created.name.trim())) break;
    }
    if (!created) return failures.push("no new role chat appeared within 150 s");
    if (/^new role$/i.test(created.name.trim()))
      failures.push('the new role is still called "New role" after 150 s');
    // Older untitled roles can still be listed, so look for this role's own name. Kruit names the
    // role from the JD itself (gate 76f64c91 saved "仓库主管" for the pasted first line), so the
    // sidebar is checked for the name the role was saved with, not the pasted line.
    const navigation = page.getByTestId("recruiting-navigation");
    const named = await navigation
      .getByText(created.name.trim())
      .first()
      .waitFor({ timeout: 30_000 })
      .then(() => true)
      .catch(() => false);
    if (!named) failures.push(`the sidebar does not show "${created.name.trim()}" within 30 s`);
    // The test role leaves the sidebar again.
    await rpc("threads/stop", { groupId: created.id, scope: "all" }).catch(() => {});
    await rpc("groups/remove", { groupId: created.id }).catch(() => {});
  });

  // A role page opens with its chat closed (also in calibration review), so open it first.
  const openComposer = async (page) => {
    const composer = page.locator('fieldset[aria-label="Message composer"]').first();
    const openChat = page.getByRole("button", { name: "Open role chat", exact: true });
    await composer.or(openChat).first().waitFor({ timeout: 20_000 });
    if (await openChat.isVisible()) await openChat.click();
    await composer.waitFor({ timeout: 20_000 });
    return composer;
  };

  await check("greeting", async (page, failures) => {
    if (!kruit?.members.length) return failures.push("no Kruit crew on this account");
    // A role team with no role, like the one every new account starts with.
    const id = crypto.randomUUID();
    await rpc("groups/create", {
      id,
      name: "New role",
      botIds: kruit.members.map((member) => member.botId),
    });
    const asked = (replies) =>
      replies.some((message) => message.blocks?.some((b) => b.kind === "ask"));
    const answered = (replies) =>
      replies.some((message) => message.role === "bot" && textOf(message).trim());
    try {
      await page.goto(`${ORIGIN}/app/g/${id}`);
      await openComposer(page);
      const box = page.locator('fieldset[aria-label="Message composer"] textarea').first();
      const before = new Set((await messages(id)).map((message) => message.id));
      await box.fill(`${FIXTURE_MARK}你好，你能帮我做什么？`);
      await box.press("Enter");
      let replies = [];
      for (let end = Date.now() + 120_000; Date.now() < end && !answered(replies); ) {
        await sleep(3_000);
        replies = (await messages(id).catch(() => [])).filter((m) => !before.has(m.id));
      }
      await sleep(5_000);
      replies = (await messages(id).catch(() => [])).filter((m) => !before.has(m.id));
      if (!answered(replies)) failures.push("no reply to a greeting within 2 min");
      if (asked(replies)) failures.push("a greeting got a role question card");
      // An unrelated second message must not answer anything or start a search.
      const second = await ask(id, `${FIXTURE_MARK}我现在有哪些在招的职位？`, answered, 120_000);
      await sleep(5_000);
      const shown = await page.getByText(/Role intake|找到 \d+ 人|Found \d+ people/).count();
      await page.screenshot({ path: path.join(OUT, "greeting.png") });
      if (asked(second)) failures.push("the second message got a role question card");
      if (shown) failures.push("a role or found people appeared after a greeting");
    } finally {
      await rpc("threads/stop", { groupId: id, scope: "all" }).catch(() => {});
      await rpc("groups/remove", { groupId: id }).catch(() => {});
    }
  });

  await check("overlap", async (page, failures) => {
    if (!fixtureRole) return failures.push(`no ${FIXTURE_MARK}role on this account`);
    const role = `${ORIGIN}/app/g/${fixtureRole.id}`;
    const pages = [
      ["home", `${ORIGIN}/app`],
      ["contacts", `${ORIGIN}/app?view=contacts&role=all`],
      ["sequence", `${ORIGIN}/app?view=sequence&role=all`],
      ["inbox", `${ORIGIN}/app?view=inbox&role=all`],
      ["interview", `${ORIGIN}/app?view=interview&role=all`],
      ["role chat", role],
      ["results", `${role}?view=results`],
      ["role contacts", `${role}?view=contacts`],
      ["profile", `${role}?view=contacts`, true],
    ];
    // Desktop and phone; a candidate profile open narrows the list beside it on desktop.
    for (const [label, viewport] of [
      ["desktop", { width: 1440, height: 900 }],
      ["phone", { width: 390, height: 844 }],
    ]) {
      await page.setViewportSize(viewport);
      for (const [name, url, openProfile] of pages) {
        await page.goto(url);
        await sleep(8_000);
        if (openProfile) {
          await page.locator("[data-candidate-name]").first().click();
          await sleep(3_000);
        }
        const where = `${name}, ${label}`;
        const before = failures.length;
        // At the top only what is laid out on top of something counts; scrolled to the end, the
        // corner dock must not cover the last line either.
        for (const item of await page.evaluate(coveredElements, { inFlowOnly: true }))
          failures.push(`${where}: ${item}`);
        await page.evaluate(() => {
          for (const el of document.querySelectorAll("*"))
            if (el.scrollHeight > el.clientHeight + 4 && /(auto|scroll)/.test(getComputedStyle(el).overflowY))
              el.scrollTop = el.scrollHeight;
        });
        await sleep(1_000);
        for (const item of await page.evaluate(coveredElements, {}))
          failures.push(`${where}, scrolled to the end: ${item}`);
        if (failures.length > before) await page.screenshot({ path: path.join(OUT, `overlap-${name}-${label}.png`) });
      }
    }
  });

  await check("dock", async (page, failures) => {
    // The account-wide Contacts view exposes the dock even when no other role is waiting.
    await page.goto(`${ORIGIN}/app?view=contacts&role=all`);
    await page.getByRole("heading", { name: /Candidates|Contacts/i }).first().waitFor();
    const logo = page.getByRole("button", { name: /^Kruit/ });
    await page.evaluate(() => localStorage.removeItem("kruit-dock-position"));
    // While another chat waits on the recruiter, a reload can open the dock as the reminder pill;
    // its Minimize turns it back into the logo this check drags.
    const showLogo = async () => {
      const pill = page.getByRole("status").filter({ hasText: /needs? your attention/ });
      await logo.first().or(pill.first()).waitFor({ timeout: 20_000 });
      if (!(await logo.count()) && (await pill.count()))
        await pill.getByRole("button", { name: "Minimize" }).click();
      await logo.first().waitFor({ timeout: 20_000 });
    };
    const waiting = page.getByRole("status").filter({ hasText: /needs? your attention/ });
    if (!(await logo.count()) && !(await waiting.count()))
      return "No pending reminder or visible dock to drag on this account.";
    await page.reload();
    await showLogo();
    const center = async () => {
      const box = await logo.first().boundingBox();
      return box && { x: box.x + box.width / 2, y: box.y + box.height / 2 };
    };
    const drag = async (dx, dy) => {
      const from = await center();
      if (!from) return failures.push("the dock logo has no box");
      await page.mouse.move(from.x, from.y);
      await page.mouse.down();
      const started = Date.now();
      for (let step = 1; step <= 10; step += 1)
        await page.mouse.move(from.x + (dx * step) / 10, from.y + (dy * step) / 10);
      const midway = await center();
      await page.mouse.up();
      if (Date.now() - started > 3_000) failures.push("the drag took longer than 3 s");
      return { from, midway };
    };
    const first = await drag(-160, -120);
    const afterFirst = await center();
    if (!first || !afterFirst) return;
    if (Math.hypot(afterFirst.x - first.from.x, afterFirst.y - first.from.y) < 100)
      failures.push("the logo did not follow a mouse drag");
    const second = await drag(100, 60);
    const afterSecond = await center();
    if (
      second &&
      afterSecond &&
      Math.hypot(afterSecond.x - afterFirst.x, afterSecond.y - afterFirst.y) < 60
    )
      failures.push("the logo could not be dragged again right after the first drag");
    await page.reload();
    await showLogo();
    const remembered = await center();
    fs.writeFileSync(
      path.join(OUT, "dock-positions.json"),
      JSON.stringify({ first, afterFirst, second, afterSecond, remembered }),
    );
    if (
      afterSecond &&
      remembered &&
      Math.hypot(remembered.x - afterSecond.x, remembered.y - afterSecond.y) > 4
    )
      failures.push("the dragged position was not remembered after a reload");
    await page.evaluate(() => localStorage.removeItem("kruit-dock-position"));
  });
} finally {
  await browser.close();
}
fs.writeFileSync(path.join(OUT, "ui-regressions.json"), JSON.stringify(results, null, 2));
process.exit(results.every((result) => result.pass) ? 0 : 1);
