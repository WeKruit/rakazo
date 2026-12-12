import assert from "node:assert/strict";
import { instantlyPushToken } from "../../../packages/adapters/src/index.ts";
import { htmlToPlainText } from "../../../packages/adapters/src/web/keyless-http-web.ts";

export async function checkNewTenantMailbox({ app, rpc, emulator, sender, candidate, group, roleId, scope, serverId, localModel, evidence, startWorker, wait }) {
  const subject = "Platform Reliability Engineer opportunity";
  const body = "Hi Riley, would you like to discuss the Platform Reliability Engineer role?";
  const request = `Save Riley at ${candidate} for this opening. Prepare this invitation from ${sender} for immediate sending after my approval: ${body}`;
  const calls = [
    { tool: "recruiting_research", input: { operation: "save_contact", name: "Riley", email: candidate } },
    { tool: "mail__ensure_role_campaign", input: { recipients: [candidate], eaccount: sender, steps: [{ subject, body }], send_hours: "any_time", timezone: "UTC" } },
    { tool: "mail__activate_campaign", input: { recipients: [candidate] } },
  ].map(step => ({ ...step, anchor: request }));
  localModel.turn(() => calls.find((step) => !step.done) ?? { text: "The requested action was recorded." });
  evidence.tenant = { userId: scope.userId, roleId, sender, candidate };
  await startWorker();
  await rpc("threads/send", { groupId: group.id, text: request });
  const card = await wait("first invitation approval", async () => {
    const page = await rpc("threads/messages", { groupId: group.id, includePeerRuns: true });
    for (const message of page.messages) {
      const ask = message.blocks.find(b => b.kind === "ask" && b.approvalEffectId && b.status === "pending");
      if (ask) return { ask, message };
    }
  }, 60000);
  const rendered = JSON.stringify(card.ask);
  for (const detail of [sender, candidate, subject, body]) assert.ok(rendered.includes(detail), detail);
  assert.equal(emulator.instantly.outbox().length, 0);
  evidence.tenant.cardId = card.message.id;
  await rpc("threads/answer", { groupId: group.id, messageId: card.message.id, runId: card.message.runId, answer: "allow" });
  const sent = await wait("actual first invitation in the synthetic mailbox", () => emulator.instantly.outbox().find(m => m.ue_type === 1));
  assert.equal(sent.from_address_email, sender);
  assert.equal(sent.to_address_email_list, candidate);
  assert.equal(sent.subject, subject);
  assert.equal(htmlToPlainText(sent.body.text), body);
  evidence.tenant.sentId = sent.id;
  const received = emulator.instantly.receive({ replyTo: sent.id, text: "Yes, I would like to learn more about this opening." });
  evidence.tenant.receivedId = received.id;
  localModel.turn({
    anchor: received.id,
    tool: "recruiting_notes",
    input: { operation: "resolve_mail_materials", suppliedCategories: [], instructionsToAssistant: null, sourceId: serverId, providerMessageId: received.id,
      outcome: "no_new_material", reason: "Riley expressed interest without providing a new document or contact.",
      recruiterUpdate: "Riley replied that they would like to learn more about this opening." },
    text: "Riley is interested in learning more about this role.",
  });
  const push = await app.app.request("/api/v1/mail-push/instantly", { method: "POST",
    headers: { authorization: "Bearer " + instantlyPushToken("internal-emulator"), "content-type": "application/json" },
    body: JSON.stringify({ event_type: "reply_received", email_account: sender }),
  });
  assert.ok(push.ok);
  const inbox = thread => rpc("recruiting/globalInbox", { spaceId: scope.spaceId, roleId, ...(thread ? { thread } : {}) });
  const row = await wait("original thread indexed for this ordinary recruiter's role", async () =>
    (await inbox()).items.find(m => m.email.providerThreadId === sent.thread_id));
  const original = await wait("original reply readable in the role Inbox", async () =>
    (await inbox({ roleId, key: row.key, emailId: received.id })).items.find(item => item.email.providerMessageId === received.id));
  assert.equal(original.roleId, roleId);
  assert.equal(original.email.sender, candidate);
  assert.equal(original.email.body, received.body.text);
  assert.equal(original.email.providerThreadId, sent.thread_id);
  assert.equal(emulator.instantly.outbox().filter(m => m.ue_type === 1).length, 1);
  evidence.tenant.threadId = sent.thread_id;
  evidence.tenant.inboxKey = row.key;
  const filing = await wait("role records the original reply and finishes handling it", () => app.prisma.externalEffect.findFirst({
    where: { kind: "recruiting_mail_disposition", status: "completed", run: { threadId: group.threadId, status: "completed" },
      result: { path: ["providerMessageId"], equals: received.id } }, select: { id: true },
  }));
  evidence.tenant.dispositionId = filing.id;
  evidence.passed = true;
}
