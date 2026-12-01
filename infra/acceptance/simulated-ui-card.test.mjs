import assert from "node:assert/strict";
import { after, test } from "node:test";
import { closeBrowser, openUi } from "./simulated-ui.mjs";

after(closeBrowser);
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
    await ui.page.setContent('<main><p>Review the localized invitation.</p><select><option selected>UTC</option><option>Pacific/Midway</option></select><article data-message-id="translated"><button onclick="this.dataset.sent=1">发送</button></article></main>');
    assert.equal(await ui.clickLabel("Send", { messageId: "translated" }), true);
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
