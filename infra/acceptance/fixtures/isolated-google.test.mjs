import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { gmailRawMessage } from "../../../packages/adapters/src/gmail-message.ts";
import { decodeSubmission, isolatedGoogle, gmailHost } from "./isolated-google.mjs";

test("a Gmail recipient can read the original text and inspect the exact named PDF bytes", () => {
  const bytes = Buffer.from([37,80,68,70,45,49,46,55,13,10,0,128,255,10,37,37,69,79,70]);
  const message = { from:"owner@example.test", to:"nash@example.test", subject:"岗位 JD", body:"Hi Nash,\nInterested?" };
  const letter = decodeSubmission(gmailRawMessage({...message,attachment:{name:"工程师 JD.pdf",bytes}}));
  assert.equal(letter.subject,message.subject); assert.equal(letter.body,message.body);
  assert.deepEqual(letter.attachments,[{name:"工程师 JD.pdf",mimeType:"application/pdf",bytes,byteLength:bytes.length,sha256:createHash("sha256").update(bytes).digest("hex")}]);
  assert.deepEqual(decodeSubmission(gmailRawMessage(message)).attachments,[]);
});

test("the pinned HTTP transport can exchange and refresh Gmail consent and discover tools", async () => {
  const google = isolatedGoogle();
  const redirect = "http://localhost/mcp/oauth/callback";
  const request = (url, body, headers = {}) =>
    google.fetch(new URL(url), {
      method: "POST",
      headers,
      body: new TextEncoder().encode(body),
    });
  const registration = await request(
    "https://accounts.google.com/register",
    JSON.stringify({ redirect_uris: [redirect] }),
  );
  const { client_id } = await registration.json();
  const verifier = "isolated-google-sign-in-verifier-abcdefghijklmnopqrstuvwxyz";
  const auth = new URL("https://accounts.google.com/o/oauth2/v2/auth");
  const scope =
    "https://www.googleapis.com/auth/gmail.send https://www.googleapis.com/auth/gmail.readonly";
  auth.search = new URLSearchParams({
    client_id,
    redirect_uri: redirect,
    code_challenge_method: "S256",
    code_challenge: createHash("sha256").update(verifier).digest("base64url"),
    scope,
  });
  const code = google.consent(auth.href).searchParams.get("code");
  const exchange = async (args) =>
    (
      await request(
        "https://oauth2.googleapis.com/token",
        new URLSearchParams({ client_id, ...args }).toString(),
      )
    ).json();
  const first = await exchange({
    grant_type: "authorization_code",
    code,
    code_verifier: verifier,
    redirect_uri: redirect,
  });
  const second = await exchange({
    grant_type: "refresh_token",
    refresh_token: first.refresh_token,
  });
  for (const token of [first, second]) {
    assert.equal(token.scope, scope);
    const tools = await request(
      `https://${gmailHost}/mcp/v1`,
      JSON.stringify({ id: 1, method: "tools/list" }),
      { authorization: `Bearer ${token.access_token}` },
    );
    assert.ok((await tools.json()).result.tools.some((tool) => tool.name === "send_message"));
  }
});
