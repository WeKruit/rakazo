import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomInt } from "node:crypto";
import { createDb, createThreadMessage } from "@rakazo/db"
import { createGroupInTransaction, createGroupRepos, pendingSessionInputs, provisionMessagingIdentity, recordTypedCardAnswers } from "@rakazo/domain/conversations"
import { editRecruitingRequirements, getRecruitingWorkspace, recruitingGlobalGroupId, archivedRecruitingRoles, openRecruitingRoles, setRecruitingRoleArchived } from "@rakazo/domain/roles";
import { expect, it } from "vitest";
import { openClaudePeer, selectRecruiterSource } from "./claude-peers.js";
import { typedRoleQuestion } from "./claude-role-opening.js";
import { roleTool } from "../tools/recruiting/role.js";
import { createEffectLedger } from "@rakazo/domain/approvals";

it.skipIf(process.env.VERIFY_DATABASE !== "1" || !process.env.DATABASE_URL)(
  "saves the consumed correction as evidence without changing the role run's opening request",
  async () => {
    const db = createDb(process.env.DATABASE_URL!);
    const p = db.prisma;
    const address = "+1666" + randomInt(1000000, 9999999);
    const { spaceId, userId, botId, threadId } = await provisionMessagingIdentity(p, { address, provider: "sendblue" }, {
      signupsEnabled: undefined, signupAllowlist: undefined,
    });
    const actor = { spaceId, userId, email: "", isDeploymentOwner: false };
    try {
      const second = await p.bot.create({ data: { spaceId, userId, name: "Search", color: "green" } });
      const group = await createGroupRepos(p).createGroup(actor, { name: "Engineer", botIds: [botId, second.id], role: true });
      const target = { threadId: group.threadId, roleId: group.roleId! };
      const message = (text: string, id = target.threadId) => createThreadMessage(p, {
        threadId: id, role: "user", blocks: [{ kind: "text", text }],
      });
      const first = await message("Remote is fine.");
      const change = "Actually Rust is a must.";
      const next = await message(change);
      const run = await p.run.create({ data: {
        spaceId, userId, botId, threadId: target.threadId, sourceMessageId: first.id, trigger: "user", status: "running",
      } });
      const tool = roleTool({ prisma: p, events: {} as never, artifacts: {} as never });
      const original = await getRecruitingWorkspace(p, actor, target);
      const input = {
        operation: "update", roleId: target.roleId, expectedRevision: original!.role.revision,
        intent: { basis: "direct", quote: change },
        brief: { fields: [], questions: [], searchFilters: [], rules: [] },
        criteria: { upsert: [{ id: "rust", priority: "hard", statement: "Rust experience",
          sourceRefs: [{ kind: "recruiter_verified", anchor: { kind: "message" } }] }] },
      };
      const call = (promptMessageId: string, args: unknown = input) => tool.run(tool.prepareArguments!(args), {
        scope: { ...target, userId, botId, spaceId, sessionId: run.id, hideVendors: true },
        invocationId: promptMessageId, operationId: run.id, promptMessageId,
        signal: new AbortController().signal, progress: () => undefined,
        memo: { getMemo: async () => undefined, setMemo: async () => undefined },
        services: { effects: createEffectLedger(p), confirmation: {} as never },
      });
      await call(next.id);
      const saved = (await getRecruitingWorkspace(p, actor, target))!.revision;
      const ref = { kind: "recruiter_verified", anchor: { messageId: next.id }, quote: change };
      expect(saved.criteria).toMatchObject([{ priority: "hard", sourceRefs: [ref] }]);
      expect(saved.brief?.rules).toContainEqual(expect.objectContaining({
        criterionId: "rust", effect: "reject", sourceRefIds: [saved.criteria[0]!.sourceRefs[0]!.id],
      }));
      expect(saved.sourceRefs.some((s) => s.anchor.kind === "message" && s.anchor.messageId === next.id)).toBe(true);
      expect((await p.run.findUniqueOrThrow({ where: { id: run.id } })).sourceMessageId).toBe(first.id);
      const foreign = await message(change, threadId);
      await expect(call(foreign.id)).rejects.toThrow(/conversation/);
      const addition = "Go is required too.";
      const extra = await message(addition);
      const both = {
        ...input,
        expectedRevision: saved.revision,
        intent: { basis: "direct", quote: addition },
        criteria: { upsert: [
          { ...input.criteria.upsert[0], sourceRefs: saved.criteria[0]!.sourceRefs },
          { id: "go", priority: "hard", statement: "Go experience",
            sourceRefs: [{ kind: "recruiter_verified", anchor: { kind: "message" } }] },
        ] },
      };
      await call(extra.id, both);
      const combined = (await getRecruitingWorkspace(p, actor, target))!.revision;
      expect(combined.criteria.map((c) => c.sourceRefs)).toMatchObject([
        [ref], [{ anchor: { messageId: extra.id }, quote: addition }],
      ]);
      for (const item of combined.criteria) {
        expect(combined.brief?.rules).toContainEqual(expect.objectContaining({
          criterionId: item.id, effect: "reject", sourceRefIds: [item.sourceRefs[0]!.id],
        }));
      }
      const later = await message("Please keep the remote option.");
      const option = (messageId: string) => ({
        ...input, expectedRevision: combined.revision,
        intent: { basis: "direct", quote: "Please keep the remote option." },
        criteria: { upsert: [{
          id: "remote", statement: "Remote", priority: "preferred", sourceRefs: [{
            id: "where", kind: "original_material", anchor: { kind: "message", messageId },
            quote: "Do not trust this attribution",
          }],
        }] },
      });
      const unconsumed = await message("Not read by this run.");
      for (const other of [foreign, unconsumed])
        await expect(call(later.id, option(other.id))).rejects.toThrow(/already read/);
      await call(later.id, option(first.id));
      const final = (await getRecruitingWorkspace(p, actor, target))!.revision;
      expect(final.criteria.find((item) => item.id === "remote")?.sourceRefs).toMatchObject([
        { anchor: { messageId: first.id }, quote: "Remote is fine." },
      ]);
    } finally {
      await p.messagingIdentity.deleteMany({ where: { address } });
      await p.organization.deleteMany({ where: { id: spaceId } });
      await p.user.deleteMany({ where: { id: userId } });
      await p.$disconnect();
      await db.pool.end();
    }
  },
);

it.skipIf(process.env.VERIFY_DATABASE !== "1" || !process.env.DATABASE_URL)(
  "binds an ordinary composer reply to its resumed question across a steps-only message",
  async () => {
    const db = createDb(process.env.DATABASE_URL!);
    const p = db.prisma;
    const address = "+1666" + randomInt(1000000, 9999999);
    const key = await provisionMessagingIdentity(p, { address, provider: "sendblue" }, {
      signupsEnabled: undefined, signupAllowlist: undefined,
    });
    const { spaceId, userId, threadId, botId } = key;
    try {
      const message = (text: string) => createThreadMessage(p, {
        threadId, role: "user", blocks: [{ kind: "text", text }],
      });
      const brief = await message("Prepare an introduction for this position.");
      const run = await p.run.create({ data: {
        spaceId, userId, threadId, botId, sourceMessageId: brief.id, trigger: "user", status: "waiting_input",
      } });
      const checkpoint = { runId: run.id, toolCallId: "open-question" };
      const question = "Open this role to prepare the introduction?";
      const options = [{ id: "one", label: "Open" }, { id: "two", label: "Hold" }];
      await createThreadMessage(p, {
        threadId, role: "bot", botId, runId: run.id,
        blocks: [{ kind: "ask", text: question, status: "pending", toolCallId: checkpoint.toolCallId, actions: options }],
      });
      await createThreadMessage(p, {
        threadId, role: "bot", botId, runId: run.id, blocks: [{ kind: "steps", steps: [] }],
      });
      const reply = "Yes, only for the introduction.";
      const answer = await message(reply);
      expect(await typedRoleQuestion(p, key, answer.id, checkpoint)).toBeUndefined();
      await recordTypedCardAnswers(p, key, { text: reply, toolCallIds: [checkpoint.toolCallId] });
      const linked = await typedRoleQuestion(p, key, answer.id, checkpoint);
      expect(linked).toEqual({ originalRequestId: brief.id });
      const source = { messageId: answer.id, ...linked };
      expect(selectRecruiterSource(source, undefined, brief.id)).toBe(source);
      expect(await typedRoleQuestion(p, key, answer.id, { ...checkpoint, toolCallId: "other-call" })).toBeUndefined();
      expect(await typedRoleQuestion(p, { ...key, userId: "other-user" }, answer.id, checkpoint)).toBeUndefined();
      expect(await typedRoleQuestion(p, key, (await message("An unrelated request")).id, checkpoint)).toBeUndefined();
    } finally {
      await p.messagingIdentity.deleteMany({ where: { address } });
      await p.organization.deleteMany({ where: { id: spaceId } });
      await p.user.deleteMany({ where: { id: userId } });
      await p.$disconnect();
      await db.pool.end();
    }
  },
);

// Stage 12-15 (chat-archive-role): archiving a role also archives its conversation, and Kruit's
// archived list and restore then found nothing because they read only roles whose chat was open.
it.skipIf(process.env.VERIFY_DATABASE !== "1" || !process.env.DATABASE_URL)(
  "lists and finds a role archived with its conversation for restore",
  async () => {
    const db = createDb(process.env.DATABASE_URL!);
    const p = db.prisma;
    const address = "+1666" + randomInt(1000000, 9999999);
    const key = await provisionMessagingIdentity(p, { address, provider: "sendblue" }, {
      signupsEnabled: undefined, signupAllowlist: undefined,
    });
    const { spaceId, userId, botId } = key;
    const owner = { spaceId, userId, email: "fixture@example.test", isDeploymentOwner: false };
    try {
      const second = (await p.bot.create({ data: { spaceId, userId, name: "Search", color: "green" } })).id;
      const role = await createGroupRepos(p).createGroup(owner, { name: "Archived role", botIds: [botId, second], role: true });
      const roleId = role.roleId!;
      const { revision } = await p.recruitingRole.findUniqueOrThrow({ where: { id: roleId } });
      await setRecruitingRoleArchived(p, owner, { operation: "archive", roleId, expectedRevision: revision });
      expect((await p.chatGroup.findUniqueOrThrow({ where: { id: role.id } })).archivedAt).not.toBeNull();
      expect(await p.recruitingRole.findFirst({ where: { ...openRecruitingRoles(key), id: roleId } })).toBeNull();
      // The old archived read: open-role scope with archivedAt flipped, which missed this role.
      expect(await p.recruitingRole.findFirst({ where: { ...openRecruitingRoles(key), archivedAt: { not: null }, id: roleId } })).toBeNull();
      expect(await p.recruitingRole.findFirst({ where: { ...archivedRecruitingRoles(key), id: roleId } })).toMatchObject({ id: roleId });
      expect(await p.recruitingRole.findFirst({ where: { ...archivedRecruitingRoles({ spaceId, userId: "other-user" }), id: roleId } })).toBeNull();
    } finally {
      await p.messagingIdentity.deleteMany({ where: { address } });
      await p.organization.deleteMany({ where: { id: spaceId } });
      await p.user.deleteMany({ where: { id: userId } });
      await p.$disconnect();
      await db.pool.end();
    }
  },
);

it.skipIf(process.env.VERIFY_DATABASE !== "1" || !process.env.DATABASE_URL)(
  "delivers each same-title brief once across concurrent opening retries",
  async () => {
    const db = createDb(process.env.DATABASE_URL!);
    const p = db.prisma;
    const address = "+1666" + randomInt(1000000, 9999999);
    const { spaceId, userId, botId } = await provisionMessagingIdentity(p, { address, provider: "sendblue" }, {
      signupsEnabled: undefined, signupAllowlist: undefined,
    });
    const dataDir = await mkdtemp(join(tmpdir(), "role-opening-"));
    const actor = { spaceId, userId, email: "fixture@example.test", isDeploymentOwner: false };
    try {
      await p.bot.update({ where: { id: botId }, data: { spawnKey: "recruiting:fixture:main" } });
      const second = await p.bot.create({ data: { spaceId, userId, name: "Search", color: "green" } });
      const home = await p.$transaction(tx => createGroupInTransaction(tx, actor, {
        id: recruitingGlobalGroupId(actor), name: "Kruit", botIds: [botId, second.id],
      }));
      const threadId = home.thread!.id;
      const wakes = new Set<string>();
      let notifications = 0;
      const peer = await openClaudePeer({
        spaceId, userId, threadId, botId, dataDir, prisma: p,
        wake: async id => {
          if (wakes.has(id)) return;
          wakes.add(id);
          throw new Error("wake unavailable");
        },
        notify: async id => { if (id === threadId && ++notifications === 1) throw new Error("notification unavailable"); },
      });
      const a = "https://example.test/A", b = "https://example.test/B";
      const text = `Open both ${a} ${b}\nCompany background: https://example.test/company`;
      const files = ["one", "two"].map(artifactId => ({
        kind: "file" as const, name: artifactId + ".pdf", size: 10, mimeType: "application/pdf", artifactId,
      }));
      const { id: messageId, blocks } = await createThreadMessage(p, {
        threadId, role: "user", blocks: [{ kind: "text", text }, ...files],
      });
      const open = (materialRef: string, title = "Engineer") =>
        peer.openRole(title, { messageId, materialRef }, role => createThreadMessage(p, {
          threadId, botId, role: "bot", clientNonce: "open-role:" + role.groupId,
          blocks: [{ kind: "role_link", ...role }],
        }), "Acme", { peopleWanted: 7 });
      await expect(open(a.slice(0, -1))).rejects.toThrow("materialRef");
      expect(await p.recruitingRole.count({ where: { spaceId } })).toBe(0);
      const [first, other, concurrent] = await Promise.all([
        open(a), open(b), peer.openRole("Engineer", { messageId, materialRef: a }, undefined, "Acme"),
      ]);
      expect(concurrent.roleId).toBe(first.roleId);
      expect(first.search).toMatchObject({ target: 7, stoppedAt: null });
      expect(other.roleId).not.toBe(first.roleId);
      const attachment = await open("one.pdf");
      for (const [role, materialRef, selected] of [[first, a, a], [other, b, b], [attachment, "one.pdf", "one"]] as const) {
        const deliver = () => peer.deliverOpening(role, { messageId, materialRef });
        const retry = async () => {
          const source = { messageId, materialRef: role.materialRef };
          const body = await peer.sourceFor(role.address, "retry", source);
          return peer.deliverRecruiterMessage(role.address, body, source);
        };
        const deliveries = role === attachment ? [await retry()] : await Promise.all([deliver(), deliver()]);
        expect(deliveries.filter(receipt => receipt?.submitted)).toHaveLength(1);
        const ids = deliveries.map(receipt => receipt?.inputId);
        expect(ids[0]).toBeTruthy();
        expect(new Set(ids).size).toBe(1);
        expect(await retry()).toEqual({ inputId: ids[0], submitted: false });
        const inputs = await p.sessionInput.findMany({ where: { session: { threadId: role.threadId } } });
        expect(inputs).toHaveLength(1);
        expect(wakes.has(inputs[0]!.sessionId)).toBe(true);
        expect(await pendingSessionInputs(p, inputs[0]!.sessionId)).toMatchObject([{ id: ids[0] }]);
        const copies = await p.message.findMany({ where: { threadId: role.threadId, role: "user" } });
        expect(copies).toHaveLength(1);
        expect(copies[0]?.blocks).toEqual(blocks);
        expect(inputs[0]?.payload).toMatchObject({ materialRef: selected, text: expect.stringContaining(text) });
        for (const file of files)
          expect(inputs[0]?.payload).toMatchObject({ text: expect.stringContaining(file.name) });
        const cards = await p.message.findMany({ where: { threadId, clientNonce: "open-role:" + role.groupId } });
        expect(cards).toHaveLength(1);
        expect(cards[0]?.blocks).toMatchObject([{ assignmentDeliveryId: ids[0] }]);
        expect(await deliver()).toEqual({ inputId: ids[0], submitted: false });
      }
      expect(notifications).toBe(3);
      expect(first.requirements).toMatchObject([{
        priority: "hard", sourceRefs: [{ quote: expect.stringContaining("standing requirement") }],
      }]);
      const target = { threadId: first.threadId, roleId: first.roleId };
      const saved = await getRecruitingWorkspace(p, actor, target);
      const removed = await editRecruitingRequirements(p, actor, {
        ...target, expectedRevision: 1, remove: [saved!.revision.criteria[0]!.id],
      });
      expect(removed.revision.criteria).toEqual([]);
      const replay = await peer.openRole("Revised title", { messageId, materialRef: a });
      expect(replay).toMatchObject({ roleId: first.roleId, label: "Engineer", requirements: [] });
      // A delayed product edit read version one before the recruiter removed the default.
      const delayed = await editRecruitingRequirements(p, actor, {
        ...target, expectedRevision: 1,
        add: [{ statement: "Not currently working at Acme", priority: "hard" }],
      }, "product");
      expect(delayed.revision.criteria).toEqual([]);
      expect(delayed.role.revision).toBe(removed.role.revision);

      const note = await createThreadMessage(p, {
        threadId, role: "user", blocks: [{ kind: "text", text: "Save the role, don't start a search." }],
      });
      const manual = await peer.openRole("Designer", { messageId: note.id }, undefined, undefined,
        { peopleWanted: 10, notYetQuote: "don't start a search" });
      expect(JSON.parse(JSON.stringify(manual))).toMatchObject({
        scope: "recruiter_account",
        visibility: expect.stringContaining("no separate privacy setting"),
        search: null,
      });
      expect(await p.recruitingSearchRequest.count({ where: { roleId: manual.roleId } })).toBe(0);
      const word = (text: string) => createThreadMessage(p, {
        threadId, role: "user", blocks: [{ kind: "text", text }],
      });
      const draft = await word("The first draft.");
      const revision = await word("Replace the ending.");
      await word("Another role's note.");
      const request = await word("Prepare the updated version.");
      const old = { messageId: request.id, materialMessageIds: [draft.id] };
      const updated = { ...old, materialMessageIds: [draft.id, revision.id] };
      const stale = await peer.sourceFor(manual.address, "draft", old);
      const ready = await peer.sourceFor(manual.address, "revision", updated);
      await expect(peer.deliverRecruiterMessage(manual.address, stale, old)).rejects.toThrow(/material/i);
      const result = await peer.deliverRecruiterMessage(manual.address, ready, updated);
      expect(result?.submitted).toBe(true);
      const delivered = await p.sessionInput.findUniqueOrThrow({ where: { id: result!.inputId } });
      expect(delivered.payload).toMatchObject({ text: expect.stringContaining("The first draft.\n\nReplace the ending.\n\nPrepare the updated version.") });
      expect(JSON.stringify(delivered.payload)).not.toContain("Another role's note.");

      // The linked brief still identifies one role. Neither entrance can amend a delivered copy.
      const again = await word(`Prepare another version for ${a}`);
      const initial = { ...old, messageId: again.id };
      const changed = { ...updated, messageId: again.id };
      const linked = await peer.openRole("Designer", { ...initial, materialRef: a });
      const original = await peer.deliverOpening(linked, initial);
      expect(original?.submitted).toBe(true);
      const reopened = await peer.openRole("Designer", { ...changed, materialRef: a });
      expect(reopened.roleId).toBe(linked.roleId);
      await expect(peer.deliverOpening(reopened, changed)).rejects.toThrow(/different material/i);
      const forward = async (source: typeof initial) => peer.deliverRecruiterMessage(
        linked.address, await peer.sourceFor(linked.address, "forward", source), source,
      );
      await expect(forward(changed)).rejects.toThrow(/different material/i);
      expect(await forward(initial)).toEqual({ inputId: original!.inputId, submitted: false });
      const [copy] = await p.message.findMany({ where: { threadId: linked.threadId, role: "user" } });
      expect(copy?.blocks).toEqual([draft.blocks, again.blocks].flat());
      expect(await p.sessionInput.findMany({ where: { session: { threadId: linked.threadId } } })).toMatchObject([
        { id: original!.inputId, payload: { text: expect.not.stringContaining("Replace the ending.") } },
      ]);
    } finally {
      await rm(dataDir, { recursive: true, force: true });
      await p.messagingIdentity.deleteMany({ where: { address } });
      await p.organization.deleteMany({ where: { id: spaceId } });
      await p.user.deleteMany({ where: { id: userId } });
      await p.$disconnect();
      await db.pool.end();
    }
  },
);
