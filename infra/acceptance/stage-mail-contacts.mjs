import assert from "node:assert/strict";
import { createRequire } from "node:module";

const origin = "https://headhunter-stage.wekruit.com";
const emails = [
  "Noah.Liu@wekruit.com",
  "Adam.ylol@wekruit.com",
  "Admin1@wekruit.com",
];
const normalize = (email) => email?.trim().toLowerCase();
const [, , mode, ...groups] = process.argv;
assert.ok(
  ["--inspect", "--profiles"].includes(mode) && groups.length,
  "Usage: --inspect|--profiles <role group ID> [...]",
);
assert.equal(
  new Set(groups).size,
  groups.length,
  "Specify distinct role groups",
);
assert.ok(
  process.env.RAKAZO_SESSION_FILE,
  "Supply a signed-in shared stage storage state",
);

const { request } = createRequire(
  new URL("../../apps/web/package.json", import.meta.url),
)("@playwright/test");
const context = await request.newContext({
  baseURL: origin,
  storageState: process.env.RAKAZO_SESSION_FILE,
  extraHTTPHeaders: { origin },
});
const rpc = async (name, input) => {
  const response = await context.post("/rpc/" + name, {
    data: { json: input },
    timeout: 90000,
  });
  assert.ok(response.ok(), name + " HTTP " + response.status());
  return (await response.json()).json;
};

try {
  const roles = new Set();
  for (const groupId of groups) {
    const { threadId } = await rpc("threads/get", { groupId });
    const workspace = await rpc("recruiting/getWorkspace", { threadId });
    assert.ok(workspace?.role?.id, "No role for the supplied thread");
    assert.ok(
      !roles.has(workspace.role.id),
      "Two inputs resolved to the same role",
    );
    roles.add(workspace.role.id);
    const keys = new Set();
    for (const email of emails) {
      const page = await rpc("recruiting/roleCandidates", {
        groupId,
        threadId,
        query: email,
        limit: 100,
      });
      assert.equal(page.nextCursor, null, "Ambiguous exact-address search");
      const matches = page.items.filter(
        (person) => normalize(person.email) === normalize(email),
      );
      assert.equal(
        matches.length,
        1,
        "Expected one candidate in this role for " + email,
      );
      const person = matches[0];
      assert.ok(
        person.key && !keys.has(person.key),
        "Recipients must have distinct identities",
      );
      keys.add(person.key);
      if (mode === "--profiles") {
        const account = await rpc("recruiting/contacts/list", {
          filters: { query: email, roleIds: [workspace.role.id] },
          limit: 100,
        });
        const records = account.items.filter(
          (contact) => normalize(contact.email) === normalize(email),
        );
        assert.equal(
          records.length,
          1,
          "Expected one matching CRM contact for " + email,
        );
        const profile = person.sourced?.savedProfile;
        assert.ok(
          profile?.education.some((study) => study.school_name),
          "Missing school for " + email,
        );
        assert.ok(
          profile.experience.some((job) => job.title && job.company_name),
          "Missing work history for " + email,
        );
        assert.deepEqual(
          records[0].savedProfile,
          profile,
          "Role and CRM profiles differ for " + email,
        );
      }
    }
    console.log(
      JSON.stringify({
        roleId: workspace.role.id,
        threadId,
        emails,
        matched: keys.size,
      }),
    );
  }
} finally {
  await context.dispose();
}
