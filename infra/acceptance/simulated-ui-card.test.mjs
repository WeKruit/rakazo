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
  } finally {
    await ui.close();
  }
});
