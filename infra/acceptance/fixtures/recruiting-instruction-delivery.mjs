import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import {
  submitConversationWakeOnce,
  wakeSessions,
} from "../../../packages/domain/conversations/session-inputs.ts";
import { observedSkillRead } from "./observed-skill-read.mjs";

const names = ["kruit", "main", "sourcer", "outreach", "scheduling"];
const slots = [[], [1, 2, 3, 4, 5, 6, 7, 8, 9, 10], [1, 3, 4], [5, 6, 7, 8, 9], [5, 9, 10]];
const sha256 = (value) => createHash("sha256").update(value).digest("hex");
const call = (name, input) => ({ type: "tool_use", id: `toolu_${randomUUID()}`, name, input });
const answer = { type: "text", text: "Instruction delivery checked." };

/** The worker builds the prompt, executes tools, restores SQL transcripts and hosts native subagents.
 * Only the model's Messages response is scripted. This fixture never requests paid work. */
export async function createRecruitingInstructionProbe() {
  const document = await readFile(
    new URL(
      "../../../docs/wekruit/handoff-2026-11-30/bakeoff/recruiting-instructions-proposed.md",
      import.meta.url,
    ),
    "utf8",
  );
  const sections = [...document.matchAll(/^\*\*模型原文\*\*\n\n((?:>[^\n]*\n)+)/gm)].map(
    ([, block]) =>
      block
        .trimEnd()
        .split("\n")
        .map((line) => line.replace(/^> ?/, ""))
        .join("\n"),
  );
  const titles = [...document.matchAll(/^### \d+\. (.+?) · /gm)].map(([, title]) => title);
  assert.equal(sections.length, 16);
  assert.equal(titles.length, 10);
  const skills = titles.map((name, index) => {
    const [description, ...body] = sections[6 + index].split("\n\n");
    return { slot: index + 1, name, description, body: body.join("\n\n") };
  });
  const received = new Map(names.map((name) => [name, new Set()]));
  const calls = new Map();
  const observed = new Set();
  let opened = false;
  let resumed = false;
  let mainCalls = 0;
  const inbound = "Incoming candidate correspondence " + randomUUID();
  let inboundSkill = false;
  let failure;
  const namedRequest = "Please use this skill for the active recruiting role.";
  const personal = {
    name: "Summarize my intake",
    description: "Summarize the role using the recruiter's preferred format.",
    body: `Read the hiring brief before summarizing. Private profile marker ${randomUUID()}.`,
  };
  let routerNamedSkill = false;
  let roleReceivedPersonalSkill = false;

  function modelBlock(request) {
    const system = request.system.map((block) => block.text).join("\n");
    const index = names.findIndex((_, i) => system.includes(sections[i + 1]));
    if (index < 0) return answer; // The SDK can issue auxiliary requests with separate prompts.
    const who = names[index];
    const blocks = request.messages.flatMap((message) =>
      typeof message.content === "string"
        ? [{ type: "text", text: message.content }]
        : message.content,
    );
    const text = blocks
      .filter((block) => block.type === "text")
      .map((block) => block.text)
      .join("\n");
    const results = blocks
      .filter((block) => block.type === "tool_result")
      .map((block) =>
        typeof block.content === "string"
          ? block.content
          : block.content.map((part) => part.text).join("\n"),
      )
      .join("\n")
      .replaceAll("\\n", "\n");
    try {
      if (who === "kruit" && text.includes(namedRequest)) {
        assert.ok(
          !text.includes(personal.body),
          "Router received the body of an unassigned personal skill from a slash command",
        );
        routerNamedSkill = true;
      }
      if (who === "main" && text.includes(namedRequest) && text.includes(personal.body))
        roleReceivedPersonalSkill = true;
      assert.equal(system.split(sections[0]).length, 2, `${who}: shared instructions loaded once`);
      assert.deepEqual(
        names.filter((_, i) => system.includes(sections[i + 1])),
        [who],
      );
      const context = [system, text].join("\n");
      assert.deepEqual(
        skills.filter((skill) => context.includes(skill.description)).map((skill) => skill.slot),
        slots[index],
        `${who}: catalog`,
      );
      assert.ok(
        !context.includes("kruit-state-machine") &&
          !context.includes("43 test scenarios") &&
          !context.includes("Kruit product principles"),
      );
      assert.ok(!skills.some((skill) => system.includes(skill.body)), `${who}: eager loading`);
      assert.ok(!system.includes("Earlier managed role instructions from the fixture."));
      if (index >= 2) assert.ok(!request.tools.some((tool) => tool.name === "Skill"));
      for (const skill of skills) {
        if (results.includes(skill.body) || text.includes(skill.body))
          received.get(who).add(skill.slot);
      }
      if (who === "main" && text.includes(inbound)) {
        const skill = skills[8];
        inboundSkill = observedSkillRead(request.messages, skill.name, skill.body, inbound);
        if (!inboundSkill)
          return call("Skill", {
            skill: "kruit-recruiting:" + skill.name.toLowerCase().replaceAll(" ", "-"),
          });
      }
      observed.add(resumed ? `${who}-resumed` : who);
    } catch (error) {
      failure ??= error;
    }
    if (who === "kruit" && !opened) {
      opened = true;
      return call("mcp__recruiting__new_role", { title: "Platform Product" });
    }
    if (who === "main" && !resumed) {
      if (mainCalls < skills.length) {
        const skill = skills[mainCalls++];
        return call("Skill", {
          skill: "kruit-recruiting:" + skill.name.toLowerCase().replaceAll(" ", "-"),
        });
      }
      if (mainCalls < skills.length + 3) {
        const specialist = names[2 + mainCalls++ - skills.length];
        return call("Agent", {
          description: "Read assigned references",
          subagent_type: specialist,
          prompt: "Read the references assigned to your work.",
        });
      }
    }
    if (index >= 2) {
      const next = calls.get(who) ?? 0;
      const slot = slots[index][next];
      if (slot) {
        calls.set(who, next + 1);
        return call("mcp__recruiting__read_file", {
          path: `skills/${skills[slot - 1].name}/SKILL.md`,
        });
      }
    }
    return answer;
  }

  async function verify({ prisma, jobs, rpc, until, userId, mainGroupId }) {
    const wait = (label, read) =>
      until(label, () => {
        if (failure) throw failure;
        return read();
      });
    const role = await wait("role opened by Kruit", () =>
      prisma.recruitingRole.findFirst({
        where: { userId, title: "Platform Product" },
        include: { sourceThread: true },
      }),
    );
    const send = (text) =>
      rpc("threads/send", { groupId: role.sourceThread.groupId, addressing: "coordinator", text });
    const named = `/${personal.name}\n${namedRequest}`;
    await rpc("threads/send", { groupId: mainGroupId, addressing: "coordinator", text: named });
    await wait(
      "main chat handles a named role skill within its assigned scope",
      () => routerNamedSkill,
    );
    await send(named);
    await wait(
      "the same explicit request loads the personal skill in its assigned role",
      () => roleReceivedPersonalSkill,
    );
    await send("Review the sourcing, mail and interview references.");
    await wait("role and three native specialists read the assigned skill bodies", () =>
      names.every(
        (name, index) =>
          observed.has(name) && slots[index].every((slot) => received.get(name).has(slot)),
      ),
    );
    await wait("role answer recorded", () =>
      prisma.run.findFirst({
        where: { threadId: role.sourceThreadId, status: "completed" },
      }),
    );
    const session = await prisma.conversationSession.findFirstOrThrow({
      where: { threadId: role.sourceThreadId },
    });
    const install = await prisma.capabilityInstall.findFirstOrThrow({
      where: { userId, source: "builtin:recruiting" },
    });
    const old = "Earlier managed role instructions from the fixture.";
    const config = install.config;
    config.bots.main.fields.instructions = sha256(JSON.stringify(old));
    await prisma.$transaction([
      prisma.bot.update({ where: { id: session.botId }, data: { instructions: old } }),
      prisma.capabilityInstall.update({
        where: { id: install.id },
        data: { config, digest: "previous-fixture-release" },
      }),
    ]);
    await wait(
      "idle role worker released its lease",
      async () =>
        !(await prisma.conversationSession.findUniqueOrThrow({ where: { id: session.id } }))
          .leaseOwner,
    );
    resumed = true;
    await send("Read back this role.");
    await wait("same stored role resumed with current instructions", () =>
      observed.has("main-resumed"),
    );
    const same = await prisma.conversationSession.findFirstOrThrow({
      where: { threadId: role.sourceThreadId },
    });
    assert.equal(same.id, session.id);
    const wake = await prisma.$transaction((tx) =>
      submitConversationWakeOnce(
        tx,
        {
          threadId: session.threadId,
          userId,
          spaceId: session.spaceId,
          botId: session.botId,
        },
        {
          kind: "followUp",
          trigger: "recruiting_checkin",
          payload: {
            internal: true,
            wakeKey: inbound,
            checkinReplyIds: ["synthetic-inbound"],
            text: inbound,
          },
        },
      ),
    );
    assert.ok(wake);
    await wakeSessions({ jobs }, [wake.sessionId]);
    await wait(
      "the identified mail woke the role with its native skill and settled the original input",
      async () =>
        inboundSkill &&
        (await prisma.sessionInput.findUniqueOrThrow({ where: { id: wake.inputId } })).deliveredAt,
    );
    console.log(
      "PASS INSTRUCTION DELIVERY",
      JSON.stringify({
        sectionsSha256: sha256(JSON.stringify(sections)),
        identities: names,
        resumed: true,
        routerNamedRoleSkillScoped: routerNamedSkill,
        roleReceivedPersonalSkill,
        inboundReplySkillVerified: inboundSkill,
        verifiedSkillBodies: Object.fromEntries(
          names.map((name) => [name, [...received.get(name)].sort((a, b) => a - b)]),
        ),
        provider: "local Messages fixture",
        externalSpendUsd: 0,
      }),
    );
  }
  return { modelBlock, verify, prepare: (rpc) => rpc("agentSkills/create", personal) };
}
