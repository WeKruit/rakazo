import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { setTimeout as sleep } from "node:timers/promises";

const origin = "https://headhunter-stage.wekruit.com";
const workspaceOwner = "admin1@wekruit.com";
const title = "[QA] Candidate email & scheduling";
const members = [
  ["[QA] Adam Yang", "stage-adamyang@wekruit.com"],
  ["[QA] Noah Liu", "stage-noahliu@wekruit.com"],
  ["[QA] Admin WeKruit", "stage-adminwekruit@wekruit.com"],
];
const manifest = "stage-mail-contacts-v1";
const sha = (text) => createHash("sha256").update(text).digest("hex");
const mode = process.argv[2];
assert.ok(mode === "--apply" || mode === "--inspect", "Choose --inspect or --apply");
assert.ok(process.env.RAKAZO_SESSION_FILE, "Supply this workspace's signed-in stage storage state");

const { request } = createRequire(new URL("../../apps/web/package.json", import.meta.url))(
  "@playwright/test",
);
const context = await request.newContext({
  baseURL: origin,
  storageState: process.env.RAKAZO_SESSION_FILE,
  extraHTTPHeaders: { origin },
});
const rpc = async (name, input = {}) => {
  const response = await context.post("/rpc/" + name, { data: { json: input }, timeout: 90000 });
  assert.ok(response.ok(), name + " HTTP " + response.status());
  return (await response.json()).json;
};

try {
  const session = await (await context.get("/api/auth/get-session")).json();
  assert.equal(
    session?.user?.email,
    workspaceOwner,
    "The active recruiter must own the intended test workspace",
  );
  const bootstrap = await rpc("bootstrap");
  assert.equal(bootstrap.me.userId, session.user.id);
  const hex = sha(manifest + ":" + bootstrap.me.userId + ":" + bootstrap.me.spaceId);
  const groupId = [
    hex.slice(0, 8),
    hex.slice(8, 12),
    "4" + hex.slice(13, 16),
    "a" + hex.slice(17, 20),
    hex.slice(20, 32),
  ].join("-");
  const getContacts = async () =>
    Promise.all(
      members.map(async ([name, email]) => {
        const result = await rpc("recruiting/contacts/list", {
          filters: { query: email },
          limit: 100,
        });
        assert.equal(result.nextCursor, null);
        const matches = result.items.filter((person) => person.email?.toLowerCase() === email);
        assert.ok(matches.length <= 1, "Conflicting contact identities for " + email);
        const person = matches[0];
        if (person) {
          assert.equal(person.name, name, "Existing address belongs to a different person");
          assert.ok(
            person.roles.some((role) => role.groupId === groupId),
            "Existing address belongs to a different role",
          );
        }
        return {
          name,
          email,
          personKey: person?.personKey ?? null,
          roleId: person?.roles.find((role) => role.groupId === groupId)?.id ?? null,
        };
      }),
    );
  let contacts = await getContacts();
  if (mode === "--apply" && contacts.some((c) => !c.personKey)) {
    const home = await rpc("onboarding/ensureRecruiting");
    const teams = (await rpc("groups/page", { limit: 200, offset: 0, archived: false })).items;
    const crew =
      teams.find((g) => g.id === home.groupId) ??
      bootstrap.groups.find((g) => g.id === home.groupId);
    assert.ok(crew?.members.length);
    const group = await rpc("groups/create", {
      id: groupId,
      name: title,
      botIds: crew.members.map((member) => member.botId),
    });
    assert.equal(group.id, groupId);
    assert.equal(group.name, title);
    assert.equal(group.spaceId, bootstrap.me.spaceId);
    let workspace = await rpc("recruiting/getWorkspace", { threadId: group.threadId });
    if (!workspace?.role) {
      const brief =
        "Private stage fixture for candidate email and scheduling. All three named contacts are synthetic. No sourcing, sending or calendar actions are requested during setup.";
      const artifact = await rpc("artifacts/create", {
        groupId,
        name: "internal-qa-brief.txt",
        mimeType: "text/plain",
        contentBase64: Buffer.from(brief).toString("base64"),
        clientNonce: manifest + ":brief",
      });
      workspace = await rpc("recruiting/createRole", {
        sourceThreadId: group.threadId,
        expectedRevision: 0,
        title,
        criteria: [],
        preferences: [],
        definitionQuestions: [],
        sourceRefs: [
          {
            id: "fixture-brief",
            kind: "original_material",
            anchor: {
              kind: "artifact",
              artifact: { artifactId: artifact.id, sha256: sha(brief) },
              locator: "text",
            },
            readState: "read",
            readAt: new Date().toISOString(),
            quote: brief,
          },
        ],
      });
    }
    assert.equal(workspace.role.title, title);
    const pending = contacts.filter((contact) => !contact.personKey);
    const csv = ["Name,Email", ...pending.map(({ name, email }) => name + "," + email)].join(
      "\r\n",
    );
    const batch = pending.length === members.length ? manifest : manifest + ":" + sha(csv);
    const artifact = await rpc("artifacts/create", {
      groupId,
      name: "internal-qa-contacts.csv",
      mimeType: "text/csv",
      contentBase64: Buffer.from(csv).toString("base64"),
      clientNonce: batch + ":csv",
    });
    await rpc("threads/send", {
      groupId,
      artifactIds: [artifact.id],
      clientNonce: batch + ":import",
      text: "Import the synthetic candidates in this CSV into this role with the exact supplied names and email addresses. This request is complete when all attached candidates are saved in Contacts. Do not search, contact anyone, send mail or create calendar events.",
    });
    console.log(JSON.stringify({ groupId, roleId: workspace.role.id, submitted: true }));
    const until = Date.now() + 240000;
    do {
      await sleep(3000);
      contacts = await getContacts();
      if (contacts.every((c) => c.personKey)) break;
    } while (Date.now() < until);
    assert.ok(
      contacts.every((c) => c.personKey),
      "The three contacts have not all appeared in the recruiter's Contacts",
    );
  }
  console.log(JSON.stringify({ groupId, contacts }, null, 2));
} finally {
  await context.dispose();
}
