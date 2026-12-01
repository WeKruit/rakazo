import assert from "node:assert/strict";
import test from "node:test";
import { checkMailConsent, checkMailHarness, loopbackBrowserRequest, loopbackMailOrigin } from "./loopback-mail.mjs";

const origin = "http://127.0.0.1:5180";
const callback = `${origin}/mcp/oauth/callback`;
const auth = new URL("https://accounts.google.com/o/oauth2/v2/auth");
auth.searchParams.set("redirect_uri", callback);

test("send acceptance requires the local web, isolated inbox and no live connector routes", () => {
  const good = { webOrigin: origin, candidateInbox: new Map() };
  checkMailHarness(good);
  for (const change of [{ liveHosts: "gmail.googleapis.com" }, { liveHosts: "accounts.google.com" },
    { crm: {} }, { candidateInbox: undefined }, { webOrigin: "https://127.0.0.1.example.test" }])
    assert.throws(() => checkMailHarness({ ...good, ...change }));
});

test("only a synthetic identity can consent to the original product callback", () => {
  checkMailConsent(auth, origin, "owner@branch-mail.example.test");
  for (const uri of ["https://accounts.google.com/mcp/oauth/callback", `${origin}/elsewhere`,
    "http://127.0.0.1:6000/mcp/oauth/callback"]) {
    const wrong = new URL(auth);
    wrong.searchParams.set("redirect_uri", uri);
    assert.throws(() => checkMailConsent(wrong, origin));
  }
  assert.throws(() => checkMailConsent(auth, origin, "owner@gmail.com"));
  assert.throws(() => checkMailConsent(auth.href.replace("accounts.google.com", "other.example.test"), origin));
});

test("browser navigation can reach only the configured local application", () => {
  assert.equal(loopbackBrowserRequest(callback, origin), true);
  for (const url of [auth.href, "https://gmail.googleapis.com/gmail/v1/users/me/messages/send",
    "https://mail.google.com/", "http://127.0.0.1:9999/", "https://127.0.0.1.evil.example/"])
    assert.equal(loopbackBrowserRequest(url, origin), false);
  assert.throws(() => loopbackMailOrigin("https://mail.google.com/"));
});
