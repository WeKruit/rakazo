import assert from "node:assert/strict";
import { after, test } from "node:test";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { closeBrowser, dialogMoveProblem, observePageLoad, openUi, screenTiming } from "./simulated-ui.mjs";
import { candidatePublicDocuments } from "./fixtures/candidate-public-documents.mjs";

after(closeBrowser);
test("reviewer timing keeps the first target marker, switch, ready time and timed-out lower bound apart", () => {
  // liveCF two-openings: the brief marker showed, the view never settled, and the harness stopped waiting.
  const timedOut = screenTiming({
    roleSwitchSeconds: 4.2,
    firstContentSeconds: 1.3,
    loadSeconds: 34.5,
    settleTimedOut: true,
    targetStatus: "timed_out",
  });
  assert.doesNotMatch(timedOut, /total wait was 34\.5 s/);
  assert.match(timedOut, /role switch took 4\.2 s/);
  assert.match(timedOut, /first marker .* 1\.3 s .*may still be loading/);
  assert.match(timedOut, /at least 34\.5 s.*lower bound/);
  assert.match(timedOut, /timed_out/);

  const ready = screenTiming({
    roleSwitchSeconds: 0.5,
    firstContentSeconds: 0.9,
    targetReadySeconds: 1.1,
    loadSeconds: 1.8,
    targetStatus: "ready",
  });
  assert.match(ready, /ready after 1\.1 s/);
  assert.match(ready, /total wait was 1\.8 s/);
  assert.doesNotMatch(ready, /lower bound/);

  const looked = screenTiming({
    firstContentSeconds: 2,
    targetReadySeconds: 2.4,
    loadSeconds: 2.4,
    settleTimedOut: true,
    targetStatus: "timed_out",
  });
  assert.match(looked, /looked ready after 2\.4 s/);
  assert.doesNotMatch(looked, /total wait was 2\.4 s/);

  assert.match(
    screenTiming({ firstContentSeconds: null, targetStatus: "failed" }),
    /was not observed/,
  );
  assert.equal(screenTiming({ url: "/app" }), "");
});

test("Shortlist timing separates visible content from loading and ignores unrelated RPC timings", () => {
  const load = { calls: [{ call: "today.read", requestStartMs: 240 }] };
  const shell = "Candidates · Contacts · Shortlist";
  assert.equal(observePageLoad(load, shell, false, false, 300), false);
  assert.equal(load.loadSeconds, undefined);
  assert.equal(load.firstContentSeconds, undefined);
  assert.equal(observePageLoad(load, shell + " Ada", true, true, 900), false);
  assert.equal(load.firstContentSeconds, 0.9);
  assert.equal(load.loadingAtFirstContent, true);
  assert.equal(observePageLoad(load, shell + " Ada 加载中…", false, true, 1200), false);
  assert.equal(load.loadSeconds, undefined);
  assert.equal(observePageLoad(load, shell + " Ada", false, true, 1800), true);
  observePageLoad(load, shell + " Ada Lin", false, true, 5100);
  assert.equal(load.firstContentSeconds, 0.9);
  assert.equal(load.loadSeconds, 1.8);
  assert.equal(load.loading, false);
  assert.equal(load.loadingObserved, true);
  assert.equal(load.loadSecondsWithoutTestQueue, undefined);
});

test("Brief timing uses the exact role link, separates switching and waits for requirements", async () => {
  const ui = await openUi({ origin: "http://127.0.0.1", cookie: "fixture=local" });
  try {
    let documents = 0;
    await ui.page.route("**/*", route => {
      documents++;
      return route.fulfill({ contentType: "text/html", body: `<main>
        <button onclick="history.pushState({}, '', '/app?view=roles'); roles.hidden=false">Role directory</button>
        <section id="roles" aria-label="All roles" hidden><p aria-live="polite">1–2 of 2</p>
          <a href="/app/g/role-aa?view=conversation">Open Engineer</a>
          <a href="/app/g/role-a?view=conversation" onclick="event.preventDefault(); history.pushState({}, '', this.href); setTimeout(()=>brief.hidden=false,300)">Open Engineer</a>
        </section>
        <a href="/app/g/role-aa?view=results&brief=1">Job brief</a>
        <a id="brief" hidden href="/app/g/role-a?view=results&brief=1" onclick="event.preventDefault(); history.pushState({}, '', this.href); panel.hidden=false; setTimeout(()=>criteria.hidden=false,450)">Job brief</a>
        <aside id="panel" aria-label="Job brief" hidden><h2>Job brief</h2>
          <div id="criteria" data-slot="card-title" hidden>Must-haves</div>
        </aside></main>` });
    });
    await ui.page.goto("http://127.0.0.1/app/g/role-aa?view=results");
    await ui.openPage("brief", "role-a");
    const screen = await ui.view();
    assert.equal(documents, 1);
    assert.equal(screen.url, "/app/g/role-a?view=results&brief=1");
    assert.equal(screen.navigation, "link");
    assert.ok(screen.roleSwitchSeconds >= 0.3);
    assert.ok(screen.firstContentSeconds >= 0.4);
    assert.ok(screen.targetReadySeconds >= screen.firstContentSeconds);
    assert.ok(screen.loadSeconds >= screen.targetReadySeconds + 0.2);
    assert.equal(screen.targetStatus, "ready");
    await ui.openPage("brief", "role-a");
    const already = await ui.view();
    assert.equal(already.targetStatus, "already_open");
    assert.equal(already.loadSeconds, undefined);
  } finally { await ui.close(); }
});

test("Brief timing distinguishes an unavailable role from a failed panel without recording a successful load", async () => {
  const ui = await openUi({ origin: "http://127.0.0.1", cookie: "fixture=local" });
  try {
    await ui.page.route("**/*", route => route.fulfill({ contentType: "text/html; charset=utf-8", body: `<main>
      <button>岗位目录</button><section aria-label="全部岗位"><p aria-live="polite">还没有职位。</p></section>
      <a href="/app/g/role-a?view=results&brief=1" onclick="event.preventDefault(); history.pushState({}, '', this.href); panel.hidden=false">岗位需求</a>
      <aside id="panel" aria-label="岗位需求" hidden><section><p role="alert">无法加载招聘，请刷新重试。</p></section></aside>
    </main>` }));
    await ui.page.goto("http://127.0.0.1/app/g/role-a?view=results");
    await assert.rejects(ui.openPage("brief", "role-b"), /not available/);
    const missing = await ui.view();
    assert.equal(missing.targetStatus, "unavailable");
    assert.equal(missing.loadSeconds, undefined);
    await assert.rejects(ui.openPage("brief", "role-a"), /failed/);
    const failed = await ui.view();
    assert.equal(failed.targetStatus, "failed");
    assert.equal(failed.firstContentSeconds, null);
    assert.equal(failed.loadSeconds, undefined);
    assert.equal(failed.roleSwitchSeconds, undefined);
  } finally { await ui.close(); }
});

test("first role screen observations include a New role UUID and exclude unrelated groups", async () => {
  const ui = await openUi({
    origin: "http://127.0.0.1", cookie: "fixture=local", chinese: false,
    email: undefined, password: undefined, out: undefined, readCandidateDocument: undefined,
  });
  const group = "c3636bfd-636d-4cb0-bb74-e38675996f25";
  try {
    await ui.page.route("**/*", route => route.fulfill({contentType: "text/html", body: '<main data-testid="transcript">New role</main>'}));
    await ui.page.goto("http://127.0.0.1/app/g/role-other?view=conversation");
    assert.equal((await ui.firstSeen([group])).roleTranscript, undefined);
    await ui.page.goto("http://127.0.0.1/app/g/" + group + "?view=conversation");
    assert.ok((await ui.firstSeen([group])).roleTranscript);
  } finally { await ui.close(); }
});

test("pages and chats open through one exact visible navigation link instead of a reload", async () => {
  const ui = await openUi({ origin: "http://127.0.0.1", cookie: "fixture=local" });
  try {
    let documents = 0;
    const go = "event.preventDefault(); history.pushState({}, '', this.getAttribute('href'))";
    await ui.page.route("**/*", route => {
      documents++;
      return route.fulfill({ contentType: "text/html", body: `<main><nav>
        <a href="/app?view=contacts&role=all" onclick="${go}">Candidates</a>
        <a href="/app/g/role-x?view=conversation" onclick="${go}">Conversation</a>
        <a href="/app?view=inbox&role=all" onclick="event.preventDefault()">Emails</a>
        <a href="/app?view=interview&role=all" onclick="${go}">Interview</a>
        <a href="/app?view=interview&role=all" onclick="${go}">Interview</a>
      </nav><p>The recruiter's workspace with enough visible text to settle.</p></main>` });
    });
    await ui.page.goto("http://127.0.0.1/app/g/role-x?view=results");
    await ui.openPage("contacts");
    assert.equal((await ui.view()).navigation, "link");
    await ui.openChat("role-x");
    const chat = await ui.view();
    assert.equal(chat.url, "/app/g/role-x?view=conversation");
    assert.equal(chat.navigation, "link");
    assert.equal(documents, 1);
    const group = "c3636bfd-636d-4cb0-bb74-e38675996f25";
    await ui.page.evaluate(id => history.pushState({}, "", "/app/g/" + id + "?view=conversation"), group);
    await ui.openChat(group);
    assert.equal(documents, 1, "stay in the conversation opened by New role");
    // An interrupted link is a failed open, never a silent reload or a sample of the previous page.
    await assert.rejects(ui.openPage("inbox"), /did not open/);
    const interrupted = await ui.view();
    assert.equal(interrupted.targetStatus, "failed");
    assert.equal(interrupted.loadSeconds, undefined);
    assert.equal(documents, 1);
    // Two links to one page are not an exact choice: the reload stays a measured document load.
    await ui.openPage("interview");
    assert.equal((await ui.view()).navigation, "document");
    assert.equal(documents, 2);
  } finally { await ui.close(); }
});

test("a bounded chat observation includes the message in the reopened viewport", async () => {
  const ui = await openUi({ origin: "http://localhost", cookie: "fixture=local" });
  try {
    await ui.page.setContent(`<main>Workspace overview behind the conversation</main>
      <section data-stacked-conversation-panel><h2>Selected conversation</h2>
        <div id="history" style="height:100px;overflow:auto">
          <div data-message-id="older" style="height:300px">Earlier discussion. ${"Old text. ".repeat(150)}</div>
          <div data-message-id="recent" style="height:100px">The revised proposal is ready for review.</div>
        </div></section>`);
    const history = ui.page.locator("#history");
    await history.evaluate(node => { node.scrollTop = node.scrollHeight; });
    assert.match((await ui.view(150)).text, /The revised proposal is ready for review/);
    await history.evaluate(node => { node.scrollTop = 0; });
    assert.doesNotMatch((await ui.view(150)).text, /revised proposal|Workspace overview/);
  } finally { await ui.close(); }
});

test("the main chat readback records the actual document after a browser reload", async () => {
  const out = await mkdtemp(path.join(tmpdir(), "main-chat-readback-"));
  const ui = await openUi({ origin: "http://127.0.0.1", cookie: "fixture=local", out });
  try {
    let reads = 0;
    await ui.page.route("http://127.0.0.1/app/g/recruiting-global-fixture", route => route.fulfill({
      contentType: "text/html",
      body: `<main><p data-message-id="draft">${++reads === 1 ? "The full draft appears on the first visit." : "Only an acknowledgement was saved."}</p></main>`,
    }));
    await ui.openChat("recruiting-global-fixture");
    const screens = await ui.readChatAcrossReload();
    assert.match(screens.before.text, /full draft/);
    assert.match(screens.after.text, /acknowledgement/);
    assert.doesNotMatch(screens.after.text, /full draft/);
    assert.equal(reads, 2);
    assert.notEqual(screens.before.screenshot, screens.after.screenshot);
  } finally { await ui.close(); }
});

test("a role reload records missing, repeated and docked messages separately from the requested chat", async () => {
  const out = await mkdtemp(path.join(tmpdir(), "role-chat-readback-"));
  const ui = await openUi({ origin: "http://127.0.0.1", cookie: "fixture=local", out });
  try {
    let reads = 0;
    await ui.page.route("http://127.0.0.1/app/g/role-a**", route => route.fulfill({
      contentType: "text/html",
      body: `<main><p data-message-id="hidden" hidden>Old message</p>
        ${++reads === 1 ? '<p data-message-id="note">The role has one saved note.</p>' :
          '<p data-message-id="answer">Saved the requirements.</p>'.repeat(2)}
        <aside data-docked-conversation><p data-message-id="global">Other chat</p></aside></main>`,
    }));
    await ui.openChat("role-a");
    const { before, after } = await ui.readChatAcrossReload("role-1");
    assert.deepEqual(before.messageIds, ["note"]);
    assert.deepEqual(after.messageIds, ["answer", "answer"]);
    assert.match(after.url, /role-a/);
    assert.equal(reads, 2);
  } finally { await ui.close(); }
});

test("a selected candidate document is readable only at its registered public link", async () => {
  const document = {
    url: "https://resume.example.test/selected-person.txt",
    text: "Selected candidate CV\nRecovered a production service after a failed upgrade.",
  };
  const source = candidatePublicDocuments();
  source.register([document]);
  const ui = await openUi({ origin: "http://127.0.0.1", cookie: "fixture=local", readCandidateDocument: url => source.response(url, "GET") });
  try {
    await ui.page.context().route("http://127.0.0.1/app/source", route => route.fulfill({
      contentType: "text/html; charset=utf-8",
      body: `<main>The candidate provided these links in their original email.
        <a href="${document.url}" target="_blank">Submitted résumé</a>
        <a href="https://resume.example.test/withdrawn.html" target="_blank">Other link</a></main>`,
    }));
    await ui.open("/app/source");
    assert.doesNotMatch((await ui.view()).text, /failed upgrade/);
    assert.equal(await ui.click("Submitted résumé"), true);
    const read = await ui.view();
    assert.equal(read.openedLink.status, "read");
    assert.match(read.text, /Recovered a production service/);
    assert.match(read.openedLink.sha256, /^[a-f0-9]{64}$/);
    assert.equal(read.openedLink.destination, document.url);
    assert.equal(await ui.click("Other link"), true);
    const missing = await ui.view();
    assert.equal(missing.openedLink.status, "unavailable");
    assert.doesNotMatch(missing.text, /failed upgrade/);
    assert.equal(missing.openedLink.sha256, undefined);
  } finally { await ui.close(); }
});

test("a selected long calendar event exposes its rendered attendee response, distinct from the status filter", async () => {
  const ui = await openUi({ origin: "http://localhost", cookie: "fixture=local" });
  const event = "Technical conversation · Thursday, December 10, 2026, 2:00 PM – Thursday, December 10, 2026, 2:30 PM";
  try {
    await ui.page.setContent(`<main><p>${"Calendar hours ".repeat(100)}</p>
      <button>Event status</button>
      <button data-event-id="selected" aria-label="${event}" onclick="document.querySelector('aside').hidden=false">Technical conversation</button>
      <aside hidden data-selected-event-id="selected" aria-label="Event details"><h4>Technical conversation</h4><dl>
        <dt>Attendees</dt><dd>candidate@example.test · Tentatively accepted</dd></dl></aside></main>`);
    const calendar = await ui.view();
    assert.ok(calendar.buttons.includes(event));
    await ui.click("Event status");
    const filter = await ui.view();
    assert.doesNotMatch(filter.text, /Tentatively accepted/);
    assert.equal(filter.openedEvent, undefined);
    assert.ok(await ui.click(event));
    const detail = await ui.view(120);
    assert.match(detail.text, /candidate@example.test · Tentatively accepted/);
    assert.equal(detail.openedEvent.id, "selected");
    assert.equal(detail.openedEvent.attendees, "candidate@example.test · Tentatively accepted");
  } finally { await ui.close(); }
});

test("the recruiter reads the editable draft and acts only on the chosen message", async () => {
  const ui = await openUi({ origin: "http://localhost", cookie: "fixture=local" });
  try {
    await ui.page.setContent(`<main><p>Review the outreach drafts before sending.</p>
      <article data-message-id="chosen"><form><textarea aria-label="Draft">Hello,\nA private interview invitation.</textarea></form>
        <div data-testid="mail-reply-card"><textarea aria-label="Reply body">old version</textarea>
        <button onclick="document.body.dataset.sent = this.previousElementSibling.value">Send</button></div></article>
      <article data-message-id="different"><button onclick="document.body.dataset.wrong='yes'">Send</button></article>
      <div data-testid="secret-ask-card"><form><textarea aria-label="Authentication">sensitive</textarea></form></div>
      <input type="password" aria-label="Password" value="sensitive"><button disabled>Send</button></main>`);
    const view = await ui.view();
    assert.ok(view.fields.some((s) => s.includes("Hello,\nA private interview invitation.")));
    assert.ok(view.fields.every((s) => !s.includes("sensitive")));
    assert.equal(
      await ui.clickLabel("Send", { messageId: "chosen", editedReply: "Reviewed new version" }),
      true,
    );
    assert.equal(await ui.page.locator("body").getAttribute("data-sent"), "Reviewed new version");
    assert.equal(await ui.page.locator("body").getAttribute("data-wrong"), null);
    assert.equal(await ui.clickLabel("Send", { messageId: "missing" }), false);
    await ui.page.setContent('<main><p>请核对邀请内容。</p><select><option selected>UTC</option><option>Pacific/Midway</option></select><article data-message-id="invitation"><button onclick="this.dataset.sent=1">Send</button></article></main>');
    assert.equal(await ui.clickLabel("发送", { messageId: "invitation" }), false);
    assert.equal(await ui.clickLabel("Send", { messageId: "invitation" }), true);
    assert.equal(await ui.page.getByRole("button").getAttribute("data-sent"), "1");
    const calendar = await ui.view();
    assert.match(calendar.text, /UTC/);
    assert.doesNotMatch(calendar.text, /Pacific\/Midway/);
    await ui.page.setContent(`<main>Kruit main chat<button>Open role</button><textarea aria-label="Main message"></textarea></main>
      <section aria-label="Seattle role" data-stacked-conversation-panel>
        <h2>Seattle role</h2><p>Confirm the first email to Ethan</p><button>Approve</button><textarea aria-label="Role message"></textarea>
      </section>`);
    const role = await ui.view();
    assert.match(role.text, /Confirm the first email to Ethan/);
    assert.deepEqual(role.buttons, ["Approve"]);
    assert.deepEqual(role.fields, ["Role message"]);

  } finally {
    await ui.close();
  }
});

test("the recruiter can open a unique visible inbox correspondent and distinguish two conversations for the same person", async () => {
  const ui = await openUi({ origin: "http://localhost", cookie: "fixture=local" });
  try {
    await ui.page.setContent(`<main data-testid="account-inbox"><ul><li>
      <button aria-label="person@example.test · Platform · Interview" onclick="document.querySelector('output').textContent='Interview thread'">
        <span>person@example.test</span><span>Interview</span>
      </button></li></ul><output></output></main>`);
    assert.equal(await ui.click("person@example.test"), true);
    assert.equal(await ui.page.locator("output").textContent(), "Interview thread");
    await ui.page.locator("ul").evaluate(list => list.insertAdjacentHTML("beforeend",
      '<li><button aria-label="person@example.test · Research · Portfolio"><span>person@example.test</span></button></li>'));
    assert.equal(await ui.click("person@example.test"), false);
    assert.equal(await ui.click("person@example.test · Platform · Interview"), true);
  } finally { await ui.close(); }
});

test("a profile button remains selectable beside two email links with the same label", async () => {
  const ui = await openUi({ origin: "http://localhost", cookie: "fixture=local" });
  try {
    await ui.page.setContent(`<main><button onclick="this.dataset.open='yes'">same@example.test</button>
      <a href="mailto:same@example.test">same@example.test</a>
      <a href="mailto:same@example.test">same@example.test</a></main>`);
    assert.ok((await ui.view()).buttons.includes("[button] same@example.test"));
    assert.equal(await ui.click("same@example.test"), false);
    assert.equal(await ui.click("[link] same@example.test"), false);
    assert.equal(await ui.click("[link 2] same@example.test"), false);
    assert.match(ui.clickProblem, /external application/);
    assert.equal(await ui.click("[button] same@example.test"), true);
    assert.equal(await ui.page.locator("button").getAttribute("data-open"), "yes");
  } finally { await ui.close(); }
});

test("numbered links select only the observed visual occurrence and reject stale choices", async () => {
  const ui = await openUi({ origin: "http://localhost", cookie: "fixture=local" });
  try {
    await ui.page.setContent(`<main style="display:flex;flex-direction:column-reverse">
      <a href="#lower">Role memory</a><a href="#upper">Role memory</a>
      <a hidden href="#private">Role memory</a><button>Role memory</button>
      <button>Edit</button><button>Edit</button></main>`);
    const second = "[link 2] Role memory";
    const screen = await ui.view();
    assert.deepEqual(screen.buttons.filter(label => label.startsWith("[link ")).sort(),
      ["[link 1] Role memory", second]);
    assert.equal(await ui.click("Role memory"), false);
    assert.equal(await ui.click("[link] Role memory"), false);
    assert.equal(await ui.click("[button 2] Edit"), false);
    assert.equal(await ui.click("[link 3] Role memory"), false);
    assert.equal(await ui.click(second), true);
    assert.ok(ui.page.url().endsWith("#lower"));
    await ui.page.locator("main").evaluate(node => node.style.flexDirection = "column");
    assert.equal(await ui.click(second), false);
    await ui.view();
    await ui.page.locator("a").nth(1).evaluate(node => node.replaceWith(node.cloneNode(true)));
    assert.equal(await ui.click(second), false);
    await ui.view();
    await ui.page.locator("a").nth(1).evaluate(node => node.href = "#changed");
    assert.equal(await ui.click(second), false);
    assert.ok(ui.page.url().endsWith("#lower"));
  } finally { await ui.close(); }
});

test("long original-mail links and native disclosures are selectable using their public labels", async () => {
  const ui = await openUi({origin:"http://localhost",cookie:"fixture=local"});
  try {
    const subject = "Re: Platform engineering — technical interview and production database recovery exercise";
    const senders = ["Hazel Vale", "Kira Reed"];
    await ui.page.setContent(`<main>
      ${senders.map((sender, i) => `<a href="#read-${i}" data-message-id="hidden-${i}">Original email · ${subject} · ${sender} · Dec ${i + 1}</a>`).join("")}
      ${senders.map(sender => `<details><summary><span style="display:block">${sender}</span><span style="display:block">${subject}</span></summary>
        <p>Original from ${sender}</p></details>`).join("")}
    </main>`);
    const screen = await ui.view();
    const link = "Original email · " + subject + " · Kira Reed · Dec 2";
    assert.ok(screen.buttons.includes(link));
    assert.ok(screen.buttons.includes("Kira Reed " + subject));
    assert.doesNotMatch(JSON.stringify(screen.buttons), /hidden-/);
    assert.equal(await ui.click(link), true);
    assert.ok(ui.page.url().endsWith("#read-1"));
    assert.equal(await ui.click(subject), false);
    assert.match(ui.clickProblem, /2 visible controls/);
    assert.equal(await ui.page.locator("details[open]").count(), 0);
    assert.equal(await ui.click("Kira Reed " + subject), true);
    assert.match((await ui.view()).text, /Original from Kira Reed/);
    await ui.page.locator("details").first().evaluate(el => el.remove());
    assert.equal(await ui.click(subject), true);
    assert.equal(await ui.page.locator("details[open]").count(), 0);
    await ui.page.setContent('<main><a href="#one">Same message</a><a href="#two">Same message</a><a hidden href="#private">Same message</a></main>');
    assert.equal(await ui.click("Same message"), false);
    assert.match(ui.clickProblem, /2 visible controls/);
    assert.ok(!ui.page.url().endsWith("#one"));
  } finally { await ui.close(); }
});

test("the recruiter can open a reply card's original email before approving", async () => {
  const ui = await openUi({ origin: "http://localhost", cookie: "fixture=local" });
  try {
    await ui.page.setContent(`<main><p>Review the candidate’s original message before approving the reply.</p><article data-message-id="candidate">
      <details><summary>Original email</summary><p>Which salary range applies?</p></details>
      <button onclick="document.body.dataset.sent = 'yes'">Send</button>
    </article></main>`);
    const closed = await ui.view();
    assert.ok(closed.buttons.includes("Original email"));
    assert.doesNotMatch(closed.text, /Which salary range applies/);
    assert.equal(await ui.click("Original email"), true);
    assert.match((await ui.view()).text, /Which salary range applies/);
    assert.equal(await ui.page.locator("body").getAttribute("data-sent"), null);
  } finally {
    await ui.close();
  }
});

test("follows a saved internal record in its own browser tab and reads the focused item", async () => {
  const ui = await openUi({ origin: "http://localhost", cookie: "fixture=local" });
  try {
    await ui.page.context().route("http://localhost/app/**", async route => {
      const original = new URL(route.request().url()).pathname === "/app/original";
      await route.fulfill({ contentType: "text/html", body: original
        ? '<main><a href="/app/other">Open the saved note</a></main><section data-stacked-conversation-panel><a href="/app/role?note=mine" target="_blank">Open the saved note</a></section>'
        : '<main><div>' + "Older entries. ".repeat(60) + '</div><section data-testid="recruiting-detail-panel"><ul><li tabindex="-1" id="saved">My interview brief</li></ul></section></main><script>document.querySelector("#saved").focus()</script>' });
    });
    await ui.open("/app/original");
    assert.equal(await ui.click("Open the saved note"), true);
    assert.match(ui.page.url(), /note=mine/);
    assert.match((await ui.view(40)).text, /My interview brief/);
  } finally { await ui.close(); }
});

test("an attachment that uploads after the composer clears still yields the original send receipt", async () => {
  const origin = "http://localhost";
  const ui = await openUi({ origin, cookie: "fixture=local" });
  try {
    await ui.page.route(origin + "/rpc/threads/send", route => route.fulfill({ json: { json: { seq: 7 } } }));
    await ui.page.route(origin + "/app/chat", route => route.fulfill({
      contentType: "text/html",
      body: `<div data-testid="composer-bar"><input type="file"><textarea role="combobox"></textarea>
        <button onclick="this.previousElementSibling.value=''; setTimeout(send, 2000)">Send</button>
        <script>function send() { fetch('/rpc/threads/send', { method: 'POST', headers: {'Content-Type':'application/json'},
          body: JSON.stringify({json:{groupId:'role-a'}}) }); }</script></div>`,
    }));
    await ui.page.goto(origin + "/app/chat");
    assert.equal(await ui.say("Review the file", { name: "people.csv", lines: ["name"] }), true);
    const actions = await ui.actionsSince(ui.lastPressAt);
    assert.deepEqual(actions.map(({ groupId, seq }) => [groupId, seq]), [["role-a", 7]]);
  } finally { await ui.close(); }
});

test("the recruiter leaves a file preview with its visible control before composing in the role", async () => {
  const ui = await openUi({ origin: "http://localhost", cookie: "fixture=local" });
  try {
    await ui.page.setContent(`<main><section data-stacked-conversation-panel><h2>Platform engineering role conversation</h2>
      <div data-testid="composer-bar"><textarea role="combobox"></textarea>
      <button onclick="document.body.dataset.sent=this.previousElementSibling.value;this.previousElementSibling.value=''">Send</button></div>
      </section></main>
      <dialog><h2>round.csv</h2><pre>Test candidate, source</pre>
      <button onclick="this.closest('dialog').close()">Close preview</button></dialog>`);
    await ui.page.locator("dialog").evaluate(node => node.showModal());
    const preview = await ui.view();
    assert.equal(preview.dialogOpen, true);
    assert.equal(preview.chatComposerVisible, false);
    assert.deepEqual(preview.buttons, ["Close preview"]);
    assert.ok(dialogMoveProblem(preview, {action:"say"}));
    assert.equal(dialogMoveProblem(preview, {action:"done"}), null);
    assert.equal(dialogMoveProblem(preview, {action:"click",text:"Close preview"}), null);
    assert.ok(await ui.page.locator("dialog").isVisible());
    assert.equal(await ui.page.locator("textarea").inputValue(), "");
    assert.equal(await ui.click("Close preview"), true);
    const chat = await ui.view();
    assert.equal(chat.chatComposerVisible, true);
    assert.equal(dialogMoveProblem(chat, {action:"say"}), null);
    assert.equal(await ui.say("Review my selected candidate"), true);
    assert.equal(await ui.page.locator("body").getAttribute("data-sent"), "Review my selected candidate");
  } finally { await ui.close(); }
});

test("pressing an email address leaves the isolated recruiter in the product", async () => {
  const ui = await openUi({ origin: "http://localhost", cookie: "fixture=local" });
  try {
    await ui.page.context().route("http://localhost/app/role", route => route.fulfill({
      contentType: "text/html",
      body: '<main><a href="mailto:hiring-lead@branch-mail.example.test" target="_blank">hiring-lead@branch-mail.example.test</a></main>',
    }));
    await ui.open("/app/role");
    assert.equal(await ui.click("hiring-lead@branch-mail.example.test"), false);
    assert.match(ui.clickProblem, /external application/);
    assert.equal(ui.page.url(), "http://localhost/app/role");
  } finally { await ui.close(); }
});
