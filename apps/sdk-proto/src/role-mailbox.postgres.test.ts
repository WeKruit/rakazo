import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDb } from "@rakazo/db";
import { createAccount, openRoleConversation } from "./account.ts";
import { createRoleMailbox } from "./role-mailbox.ts";
import { startEmulators } from "./emulators.ts";
import { sendCardReceipts } from "./send-card-receipts.ts";
import { startRecruitingMcp } from "./recruiting-mcp.ts";

const url = process.env.INBOX_TEST_DATABASE_URL;
(url ? describe.sequential : describe.skip)("role mail over its authenticated MCP connection", () => {
  const db = createDb(url!);
  const mailbox = "owner@example.test", person = "same@example.test";
  const aCampaign = randomUUID(), bCampaign = randomUUID(), aId = randomUUID(), bId = randomUUID(), incoming = randomUUID();
  const targetThread = randomUUID();
  let root: string, mail: Awaited<ReturnType<typeof startEmulators>>, server: Awaited<ReturnType<typeof startRecruitingMcp>>;
  let scope: Awaited<ReturnType<typeof createRoleMailbox>>;
  let receipts: ReturnType<typeof sendCardReceipts>;
  let account: Awaited<ReturnType<typeof createAccount>>, a: string, b: string;
  type Endpoint = { mailUrl: string; url?: string; token: string };
  let roleA: Endpoint, roleB: Endpoint;
  async function call(endpoint: Endpoint, name: string, args: Record<string, string>) {
    const response = await fetch(endpoint.mailUrl, { method: "POST", headers: { authorization: "Bearer " + endpoint.token,
      "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }) });
    if (!response.ok) throw new Error("HTTP " + response.status);
    const { result } = await response.json() as { result: { isError?: boolean; content: Array<{text: string}> } };
    if (result.isError) throw new Error(result.content[0]!.text);
    return JSON.parse(result.content[0]!.text);
  }
  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), "role-mail-db-"));
    account = await createAccount(db.prisma, root, "Mail scope");
    a = (await openRoleConversation(db.prisma, account.actor, "A")).roleId;
    b = (await openRoleConversation(db.prisma, account.actor, "B")).roleId;
    mail = await startEmulators(mailbox);
    scope = await createRoleMailbox(db.prisma, account.actor, mail.base, mailbox);
    receipts = sendCardReceipts(db.prisma, account.actor, scope);
    server = await startRecruitingMcp(db.prisma, { base: mail.base, sender: mailbox, roleMailbox: scope, sendReceipts: receipts,
      connected: () => true, blip: () => false, calendarConnected: () => false, calendar: async () => null });
    roleA = server.forRole({ ...account.actor, roleId: a });
    roleB = server.forRole({ ...account.actor, roleId: b });
    await scope.bind(aCampaign, a);
    await scope.bind(bCampaign, b);
    mail.instantly.seedMailboxHistory([
      [aId, randomUUID(), aCampaign, "This role's resume"], [bId, randomUUID(), bCampaign, "Private other role phone"],
      [incoming, targetThread, null, "Interested"], [randomUUID(), randomUUID(), null, "Different mailbox"],
    ].map(([id, threadId, campaignId, text], i) => ({ id: id!, threadId: threadId!, campaignId: campaignId!,
      candidate: person, mailbox: i === 3 ? "foreign@example.test" : mailbox, inbound: true, subject: "Message " + i,
      text: text!, at: new Date(Date.now() + i).toISOString() })));
  });
  afterAll(async () => {
    server?.close(); mail?.close();
    if (account) await db.prisma.user.delete({where: {id: account.actor.userId}});
    await db.prisma.$disconnect();
    await db.pool.end();
    if (root) await rm(root, {recursive: true, force: true});
  });
  it("exposes neither another role's campaign nor an unassigned incoming email to a role", async () => {
    expect((await call(roleA, "list_emails", {lead: person})).items.map((r: {id: string}) => r.id)).toEqual([aId]);
    expect((await call(roleB, "list_emails", {lead: person})).items.map((r: {id: string}) => r.id)).toEqual([bId]);
    await expect(call(roleA, "get_email", {id: bId})).rejects.toThrow();
    await expect(call(roleB, "get_email", {id: incoming})).rejects.toThrow();
    const foreign = server.forRole({ ...account.actor, userId: randomUUID(), roleId: a });
    await expect(call(foreign, "get_email", {id: aId})).rejects.toThrow("403");
    await expect(call({...roleA, mailUrl: roleB.mailUrl}, "get_email", {id: bId})).rejects.toThrow("401");
    await expect(call(roleA, "reply_to_email", {reply_to_uuid: bId, subject:"Wrong", eaccount: mailbox, body_text:"Wrong"})).rejects.toThrow();
    expect(mail.instantly.outbox()).toHaveLength(4);
  });
  it("assigns only the requested inbox item, then delivers on that exact thread and reads the delivery", async () => {
    const selectedId = await scope.latestInbound(person);
    expect(selectedId).toBe(incoming);
    await scope.assignInbound(a, selectedId, person);
    const email = await call(roleA, "get_email", {id: incoming});
    expect(email.body.text).toBe("Interested");
    expect((await call(roleA, "list_emails", {lead: person})).items.map((r: {id:string}) => r.id)).toEqual([incoming, aId]);
    await expect(call(roleB, "get_email", {id: incoming})).rejects.toThrow();
    await expect(scope.assignInbound(b, selectedId, person)).rejects.toThrow();
    const sent = await call(roleA, "reply_to_email", {reply_to_uuid: incoming, eaccount: mailbox, subject:"Re: Message 2", body_text:"Thanks"});
    expect(sent.thread_id).toBe(targetThread);
    expect(mail.instantly.outbox()).toHaveLength(5);
    expect((await call(roleA, "get_email", {id: sent.id})).body.text).toBe("Thanks");
    await expect(call(roleB, "get_email", {id: sent.id})).rejects.toThrow();
  });
  it("grants a single incoming email to one role when two human choices race", async () => {
    const id = randomUUID();
    mail.instantly.seedMailboxHistory([{id, threadId: randomUUID(), campaignId: null, candidate: person,
      mailbox, inbound: true, subject: "A different note", text: "Hello", at: new Date().toISOString()}]);
    const writes = await Promise.allSettled([a,b].map(roleId => scope.assignInbound(roleId, id, person)));
    expect(writes.filter(r => r.status === "fulfilled")).toHaveLength(1);
    const reads = await Promise.allSettled([roleA,roleB].map(endpoint => call(endpoint, "get_email", {id})));
    expect(reads.filter(r => r.status === "fulfilled")).toHaveLength(1);
  });
  it("reads the human answer and the exact call's send evidence inside its role and owner account", async () => {
    const sessionId = randomUUID(), allowed = randomUUID(), denied = randomUUID(), sentId = randomUUID();
    const draft = { recipients: [{email: person, name: "Riley"}], subject: "First contact", body: "The approved message" };
    await receipts.decision(a, sessionId, allowed, draft, "可以，发吧", true);
    await receipts.decision(a, sessionId, denied, draft, "[pressed cancel]", false);
    mail.instantly.seedMailboxHistory([{ id: sentId, threadId: randomUUID(), campaignId: aCampaign,
      candidate: person, mailbox, inbound: false, subject: draft.subject, text: draft.body, at: new Date().toISOString() }]);
    const provider = { content: [{type: "text", text: JSON.stringify({ campaignId: aCampaign, sent: [{id: sentId}] })}] };
    await receipts.completed(a, randomUUID(), allowed, provider);
    await receipts.completed(a, sessionId, denied, provider);
    expect((await receipts.read(a)).every(item => !item.verifiedMailboxDeliveries.length)).toBe(true);
    await receipts.completed(a, sessionId, allowed, provider);
    const query = (endpoint: Endpoint) => call({...endpoint, mailUrl: endpoint.url!}, "read_send_receipts", {recipient:person});
    const accountEndpoint = (actor: Pick<typeof account.actor, "userId" | "spaceId">) => {
      const endpoint = server.forAccount({ ...actor, newRole: async () => {throw new Error("unexpected write");} });
      return {...endpoint, mailUrl: endpoint.url};
    };
    const fromRole = await query(roleA);
    expect(fromRole).toEqual(await query(accountEndpoint(account.actor)));
    expect(fromRole.find((row: {toolCallId:string}) => row.toolCallId === allowed)).toMatchObject({
      originalHumanAnswer:"可以，发吧", decision:"approved", draft, verifiedMailboxDeliveries:[{ messageId: sentId, recipient: person }] });
    expect(fromRole.find((row: {toolCallId:string}) => row.toolCallId === denied)).toMatchObject({
      decision:"denied", verifiedMailboxDeliveries:[] });
    expect(await query(roleB)).toEqual([]);
    await expect(query(accountEndpoint({...account.actor,userId:randomUUID()}))).rejects.toThrow();
  });
});
