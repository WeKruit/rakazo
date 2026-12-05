import assert from "node:assert/strict";
import { randomUUID, createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import {
  RECRUITING_ACCOUNT_WIDE_INSTRUCTIONS,
  RECRUITING_DEFAULT_BOTS,
} from "../../../packages/core/src/recruiting-defaults.ts";

const text = "Find me 100 candidates.";
const title = "Head of Data Platform";
const result = "The role received the 100-person search and read the attached job description.";
const say = (text) => ({ type: "text", text });
const call = (name, input) => ({ type: "tool_use", id: "toolu_" + randomUUID(), name, input });

/** The actual Graphile worker and two SDK sessions exchange the request. Only Messages responses
 * are controlled. No search is purchased or represented as completed by this handoff test. */
export function newHiringBriefProbe() {
  let artifact,
    identified = false,
    opened = false,
    assigned = false,
    requestedRead = false,
    returned = false;
  const nonce = randomUUID();
  const trace = [];
  const pdf = readFile(new URL("./cases/t1.pdf", import.meta.url));
  function modelBlock(request) {
    const system = JSON.stringify(request.system);
    const frames = request.messages.flatMap((m) =>
      Array.isArray(m.content) ? m.content : [{ type: "text", text: m.content }],
    );
    const content = JSON.stringify(frames);
    if (system.includes("independently check the recruiter's consent")) {
      assert.ok(content.includes(text) && content.includes(title));
      assert.ok(content.includes("cloud data warehouses"), "the reviewer receives verified PDF text");
      const submitted = frames.find((frame) => frame.type === "text" && frame.text.includes("proposedRole"));
      const evidence = JSON.parse(submitted.text);
      assert.equal(evidence.recruiter, text);
      assert.equal(evidence.attachedFiles[0].name, "brief.pdf");
      assert.equal(evidence.attachedFiles[0].artifactId, artifact.id);
      assert.ok(evidence.attachedFiles[0].text.includes(title));
      trace.push({ session: "authorization", title, evidence });
      return say("OPEN");
    }
    const has = (instructions) => system.includes(JSON.stringify(instructions).slice(1, -1));
    if (has(RECRUITING_ACCOUNT_WIDE_INSTRUCTIONS) && content.includes(text)) {
      if (!identified) {
        identified = true;
        trace.push({ session: "kruit", tool: "artifact_read", source: artifact.id });
        return call("mcp__recruiting__artifact_read", { artifactId: artifact.id });
      }
      if (!opened) {
        opened = true;
        assert.ok(content.includes("cloud data warehouses"), "the Kruit session read the uploaded original");
        assert.ok(content.includes(title));
        assert.ok(
          !request.tools.some(
            (t) => t.name.endsWith("__web_search") || t.name.endsWith("__recruiting_research"),
          ),
        );
        trace.push({ session: "kruit", tool: "new_role" });
        return call("mcp__recruiting__new_role", { title });
      }
      const target = frames
        .filter((x) => x.type === "tool_result")
        .flatMap((f) => (Array.isArray(f.content) ? f.content : []))
        .flatMap((b) => {
          try {
            return [JSON.parse(b.text)];
          } catch {
            return [];
          }
        })
        .find((v) => v.ready && v.address?.startsWith("role-"));
      if (target && !assigned) {
        assigned = true;
        trace.push({ session: "kruit", tool: "SendMessage", target: target.address });
        return call("SendMessage", {
          to: target.address,
          message: "Handle the recruiter's assignment in your role.",
          summary: "New hiring assignment",
        });
      }
      return say("The role has the assignment.");
    }
    if (
      has(RECRUITING_DEFAULT_BOTS.find((b) => b.key === "main").instructions) &&
      content.includes(text)
    ) {
      assert.ok(content.includes(artifact.id));
      if (!requestedRead) {
        requestedRead = true;
        trace.push({ session: "role", tool: "artifact_read", source: artifact.id, original: text });
        return call("mcp__recruiting__artifact_read", { artifactId: artifact.id });
      }
      if (!returned && content.includes("cloud data warehouses")) {
        returned = true;
        trace.push({
          session: "role",
          tool: "SendMessage",
          source: artifact.id,
          readOriginal: true,
        });
        return call("SendMessage", {
          to: "kruit",
          message: result,
          summary: "Role received request and read the original",
        });
      }
      return say(result);
    }
    return say("Ready.");
  }
  return {
    prepare: async () => {},
    modelBlock,
    async verify({ prisma, rpc, until, mainGroupId }) {
      const group = { groupId: mainGroupId };
      artifact = await rpc("artifacts/create", {
        ...group,
        name: "brief.pdf",
        mimeType: "application/pdf",
        contentBase64: (await pdf).toString("base64"),
      });
      const request = {
        ...group,
        addressing: "coordinator",
        text,
        artifactIds: [artifact.id],
        clientNonce: nonce,
      };
      await rpc("threads/send", request);
      const { source, card, block } = await until(
        "the new role received this exact recruiter request",
        async () => {
          const messages = (await rpc("threads/messages", group)).messages;
          const source = messages.find(
            (m) => m.role === "user" && m.blocks.some((b) => b.kind === "text" && b.text === text),
          );
          const card = messages.find(
            (m) =>
              m.role === "bot" &&
              m.blocks.some((b) => b.kind === "role_link" && b.openedFromClientNonce === nonce),
          );
          const block = card?.blocks.find(
            (b) => b.kind === "role_link" && b.openedFromClientNonce === nonce,
          );
          // The delivery id is written onto the card once the assignment reaches the role.
          return source && card && block?.assignmentDeliveryId && { source, card, block };
        },
      );
      assert.equal(block.openingRequestMessageId, source.id);
      assert.ok(block.assignmentDeliveryId);
      await until("the role reads the original PDF", () => returned);
      const role = await prisma.recruitingRole.findMany({
        where: { title },
        select: { id: true, sourceThreadId: true },
      });
      assert.equal(role.length, 1);
      const roleMessages = (await rpc("threads/messages", { groupId: block.groupId })).messages;
      const shared = roleMessages.find(
        (m) => m.role === "user" && m.blocks.some((b) => b.artifactId === artifact.id),
      );
      assert.ok(shared?.blocks.some((b) => b.kind === "text" && b.text === text));
      const sessions = await prisma.conversationSession.findMany({
        where: {
          threadId: {
            in: [
              (await prisma.thread.findFirstOrThrow({ where: { groupId: mainGroupId } })).id,
              role[0].sourceThreadId,
            ],
          },
        },
        select: { id: true, threadId: true },
      });
      assert.equal(sessions.length, 2);
      const receiver = sessions.find((session) => session.threadId === role[0].sourceThreadId);
      const journal = await prisma.sessionEntry.findFirstOrThrow({
        where: {
          sessionId: receiver.id,
          customType: "",
          OR: [
            { body: { path: ["origin", "msg_id"], equals: block.assignmentDeliveryId } },
            { body: { path: ["attachment", "origin", "msg_id"], equals: block.assignmentDeliveryId } },
          ],
        },
        select: { seq: true, body: true },
      });
      const peer = journal.body.origin ?? journal.body.attachment.origin;
      assert.equal(peer.name, "kruit");
      assert.equal(peer.verifiedLocal, true);
      assert.ok(peer.body.includes(text) && peer.body.includes(artifact.id));
      await rpc("threads/send", request);
      const reloaded = (await rpc("threads/messages", group)).messages;
      assert.equal(reloaded.filter((m) => m.role === "user" && m.id === source.id).length, 1);
      assert.deepEqual(reloaded.find((m) => m.id === card.id)?.blocks, card.blocks);
      const changes = await prisma.event.findMany({
        where: {
          threadId: card.threadId,
          type: { in: ["thread.message.created", "thread.message.updated"] },
          payload: { path: ["messageId"], equals: card.id },
        },
        orderBy: { seq: "asc" },
        select: { type: true, seq: true, payload: true },
      });
      assert.deepEqual(changes.map((event) => event.type), ["thread.message.created", "thread.message.updated"]);
      assert.ok(changes[1].seq > changes[0].seq);
      const initial = changes[0].payload.blocks.find((b) => b.kind === "role_link");
      assert.equal(initial.openingRequestMessageId, source.id);
      assert.equal(initial.assignmentDeliveryId, undefined);
      assert.equal(initial.openedFromClientNonce, nonce);
      assert.deepEqual(changes[1].payload.blocks, card.blocks);
      const evidence = {
        mode: "controlled-new-hiring-brief",
        role: role[0],
        sessions,
        source: {
          id: source.id,
          nonce,
          text,
          artifactId: artifact.id,
          sha256: createHash("sha256")
            .update(await pdf)
            .digest("hex"),
        },
        shared,
        receipt: { sessionId: receiver.id, journalSeq: journal.seq, peer },
        events: changes,
        retry: { sameCard: card.id, replayedClientNonce: nonce },
        cardId: card.id,
        block,
        trace,
      };
      if (process.env.LAUNCH_REPORT)
        await writeFile(process.env.LAUNCH_REPORT, JSON.stringify(evidence, null, 2));
      console.log(JSON.stringify(evidence));
    },
  };
}
