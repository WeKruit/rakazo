import { expect, it } from "vitest";
import { JourneyCrm, journeyCrmOrg } from "./journey-crm.js";

it("reads one CRM roster by its exact client and role labels after UUID role lookup", async () => {
  const crm = new JourneyCrm(() => undefined);
  const identity = async (path: string, body: object) =>
    crm.identity(
      new Request("http://127.0.0.1/", {
        method: "POST",
        headers: { apikey: "offline-journey-idp-service" },
        body: JSON.stringify(body),
      }),
      path,
    );
  const link = await (
    await identity("/admin/generate_link", { type: "magiclink", email: crm.email })
  ).json();
  const token = await (
    await identity("/verify", { type: "magiclink", token_hash: link.hashed_token })
  ).json();
  const call = (name: string, args: object) =>
    crm.mcp(
      new Request("http://127.0.0.1/", {
        method: "POST",
        headers: { authorization: `Bearer ${token.access_token}` },
        body: JSON.stringify({ id: 1, method: "tools/call", params: { name, arguments: args } }),
      }),
    );
  const org = { p_org: journeyCrmOrg };
  const [client] = (await (await call("list_crm_roles", org)).json()).result.structuredContent.data;
  const [role] = client.roles;
  const row = { ...org, p_client: client.client_label, p_role: role.role_label };
  expect((await call("get_crm_role", { ...org, p_role: role.role_spec_id })).status).toBe(200);
  const allowed = await call("list_crm_candidates", row);
  expect(allowed.status).toBe(200);
  expect((await allowed.json()).result.structuredContent.data.rows[0].role_spec_id).toBe(
    role.role_spec_id,
  );
  for (const change of [
    { p_org: "other" },
    { p_client: "other" },
    { p_role: "other" },
    { p_role: role.role_spec_id },
  ]) {
    expect((await call("list_crm_candidates", { ...row, ...change })).status).toBe(403);
  }
  expect((await call("get_crm_role", row)).status).toBe(403);
});
