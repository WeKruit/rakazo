import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { verifyGlobalRecruiting } from "../global-recruiting.mjs";

/** The public release reader, in a fresh product account whose external systems are synthetic. */
export async function runGlobalCrmGate({ api, origin, owner, records }) {
  assert.equal(new URL(api).hostname, "127.0.0.1");
  assert.match(owner, /^global-role-[a-f\d-]+@example\.test$/);
  const headers = { origin, "content-type": "application/json" };
  const auth = (route, body) =>
    fetch(`${api}/api/auth/${route}`, { method: "POST", headers, body: JSON.stringify(body) });
  const anonymous = await fetch(`${api}/__e2e/providers/crm-journey.example.test/mcp`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "list_crm_memberships", arguments: {} },
    }),
  });
  assert.equal(anonymous.status, 401, "The CRM provider must require a bearer grant.");
  const password = randomUUID();
  const created = await auth("sign-up/email", {
    name: "Recruiting journey",
    email: owner,
    password,
  });
  assert.ok(created.ok, `Create isolated ordinary account ${created.status}`);
  await auth("send-verification-email", { email: owner, callbackURL: `${origin}/sign-in` });
  const mails = await (await fetch(`${api}/__e2e/emails`)).json();
  const message = mails.find((mail) => JSON.stringify(mail.to).includes(owner));
  const verify = message?.text
    .split(/\s+/)
    .find((word) => word.startsWith("http") && word.includes("verify"));
  assert.ok(verify, "Verification link in the emulated mailbox");
  const signed = new URL(verify);
  const verified = await fetch(api + signed.pathname + signed.search, {
    headers,
    redirect: "manual",
  });
  assert.ok(verified.ok || verified.status === 302, "Verify internal account");
  const sign = await auth("sign-in/email", { email: owner, password });
  assert.ok(sign.ok, "Sign in after email verification");
  const cookie = sign.headers
    .getSetCookie()
    .map((x) => x.split(";")[0])
    .join("; ");
  assert.ok(cookie);
  const rpc = async (route, json = {}) => {
    const res = await fetch(`${api}/rpc/${route}`, {
      method: "POST",
      headers: { ...headers, cookie },
      body: JSON.stringify({ json }),
    });
    const body = await res.json();
    assert.ok(res.ok, `${route} ${res.status} ${JSON.stringify(body)}`);
    return body.json;
  };
  await rpc("bootstrap");
  const home = await rpc("onboarding/ensureRecruiting");
  const groups = await rpc("groups/page", {});
  const main = groups.items.find((g) => g.id.startsWith("recruiting-global-"));
  assert.ok(main);
  const target = { groupId: main.id };
  const memberships = await rpc("recruiting/crmData", { ...target, operation: "memberships" });
  const account = memberships.sources.find((s) => s.status === "ready");
  assert.ok(
    account,
    `Authenticated synthetic CRM membership ${JSON.stringify(memberships.sources.map((s) => s.status))}`,
  );
  const source = {
    serverId: account.serverId,
    serverRevision: account.serverRevision,
    organizationId: account.memberships[0].organizationId,
  };
  const crmRoles = await rpc("recruiting/crmData", { ...target, ...source, operation: "roles" });
  const crmRole = crmRoles.items[0];
  assert.ok(crmRole);
  const team = groups.items.find((g) => g.id === home.groupId);
  const botIds = team.members.map((m) => m.botId);
  const crm = await rpc("groups/create", {
    name: "Fixture Designer",
    botIds,
    crmRoleReference: {
      sourceId: source.serverId,
      serverRevision: source.serverRevision,
      organizationId: source.organizationId,
      crmRoleId: crmRole.crmRoleId,
    },
  });
  const wait = async (label, check) => {
    for (let i = 0; i < 180; i++) {
      if (await check()) return;
      await sleep(250);
    }
    throw Error(`Timed out waiting for ${label}`);
  };
  for (const [title, id] of [
    ["Fixture Engineer", main.id],
    ["Fixture Designer", crm.id],
  ]) {
    await rpc("threads/send", {
      groupId: id,
      addressing: "coordinator",
      text: `We are hiring a ${title} in Chicago. Five years of experience. English required. Client approved the interview shortlist.`,
    });
    await wait(title, () => records.some((r) => r.kind === "role" && r.operation === title));
  }
  const roles = (await rpc("recruiting/accountView", { view: "roles", limit: 50 })).roles;
  const fixed = [];
  for (const title of ["Fixture Engineer", "Fixture Designer"]) {
    const role = roles.find((r) => r.title === title);
    assert.ok(role, title);
    await rpc("groups/update", { groupId: role.groupId, name: `测试固定 · ${title}` });
    fixed.push({ roleId: role.id });
  }
  const inbox = await rpc("recruiting/accountView", {
    view: "inbox",
    roleId: fixed[1].roleId,
    limit: 50,
  });
  assert.ok(
    inbox.items[0].correspondence.emails.some((e) => e.subject === "CRM role-specific reply"),
    "Role inbox must contain the independent CRM provider's reply",
  );
  const unrelatedRole = await fetch(`${api}/rpc/groups/create`, {
    method: "POST",
    headers: { ...headers, cookie },
    body: JSON.stringify({
      json: {
        name: "Unknown role",
        botIds,
        crmRoleReference: {
          sourceId: source.serverId,
          serverRevision: source.serverRevision,
          organizationId: randomUUID(),
          crmRoleId: crmRole.crmRoleId,
        },
      },
    }),
  });
  assert.equal(
    unrelatedRole.status,
    404,
    "The product must refuse a CRM organization outside the account's membership.",
  );
  const { evidence } = await verifyGlobalRecruiting(rpc, { roles: fixed });
  assert.equal(evidence.length, 18);
  return evidence;
}
