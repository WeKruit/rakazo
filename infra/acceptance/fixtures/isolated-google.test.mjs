import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { isolatedGoogle, gmailHost } from "./isolated-google.mjs";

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
