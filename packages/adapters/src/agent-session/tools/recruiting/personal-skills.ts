import { type AgentSkill, PersonalSkillsToolInput } from "@rakazo/contracts";
import {
  buildSkillMd,
  recruitingBotKey,
  withoutRecruitingSkillCopies,
} from "@rakazo/core";
import {
  humanMessageInclude,
  isNativeHumanMessage,
  originalRecruiterMessageId,
  readSkillConversation,
  roleSourceNonce,
  type SourceMessage,
} from "@rakazo/db";
import { createPersonalSkillsService } from "../../../personal-skills.js";
import type { ActionToolDefinition } from "../contract.js";
import { recruitingToolText } from "./definition.js";
import { loadTurn, type RecruitingToolDeps } from "./turn.js";

const containsRequest = (
  source: SourceMessage | null,
  quote: string,
): source is SourceMessage =>
  Boolean(
    source &&
    isNativeHumanMessage(source) &&
    !source.runId &&
    Array.isArray(source.blocks) &&
    source.blocks.some(
      (block) =>
        block &&
        typeof block === "object" &&
        !Array.isArray(block) &&
        block.kind === "text" &&
        typeof block.text === "string" &&
        block.text.includes(quote),
    ),
  );

function publication({
  id,
  name,
  description,
  roleScope,
  enabled,
  revision,
}: AgentSkill) {
  return { id, name, description, roleScope, enabled, revision };
}

export function personalSkillsTool(
  deps: RecruitingToolDeps,
): ActionToolDefinition {
  const skills = createPersonalSkillsService(deps.prisma);
  return {
    name: "recruiting_personal_skills",
    ...recruitingToolText("recruiting_personal_skills"),
    family: "recruiting",
    effect: "internal",
    async run(args, call) {
      const input = PersonalSkillsToolInput.parse(args);
      const turn = await loadTurn(deps, call);
      const { roleId, accountWide } = await readSkillConversation(
        deps.prisma,
        turn.actor,
        turn.thread.id,
      );
      if (
        (!roleId && !accountWide) ||
        !turn.run.sourceMessageId ||
        !["user", "bot_message"].includes(turn.run.trigger)
      ) {
        throw new Error(
          "Manage a personal skill from the recruiter's own current request in a role or Kruit.",
        );
      }
      // The agent saves the procedures it works out itself (user 12-19 16:27: a general agent that
      // makes its own skills), so only publish, which copies the recruiter's own wording, matches
      // that wording against their message. Every operation still runs only on a recruiter's own
      // request, never on candidate mail or a routine (security, Development standard 12).
      const quoted = input.operation === "publish";
      const source = await deps.prisma.message.findFirst({
        where: { id: turn.run.sourceMessageId, threadId: turn.thread.id },
        include: humanMessageInclude,
      });
      if (!source || !containsRequest(source, quoted ? input.sourceQuote : ""))
        throw new Error("Quote the recruiter's original request.");
      let approval = source;
      const forwardedId = originalRecruiterMessageId(source.clientNonce);
      if (forwardedId) {
        const global = await deps.prisma.message.findFirst({
          where: {
            id: forwardedId,
            thread: {
              spaceId: turn.actor.spaceId,
              userId: turn.actor.userId,
              groupId: { startsWith: "recruiting-global-" },
            },
          },
          include: humanMessageInclude,
        });
        if (!containsRequest(global, quoted ? input.sourceQuote : ""))
          throw new Error("The original request in Kruit does not match.");
        approval = global;
      } else if (
        turn.run.trigger !== "user" ||
        source.clientNonce?.startsWith(roleSourceNonce(""))
      ) {
        throw new Error(
          "This source is not a recruiter's personal skill request.",
        );
      }
      const bot = await deps.prisma.bot.findFirst({
        where: {
          id: call.scope.botId,
          spaceId: turn.actor.spaceId,
          userId: turn.actor.userId,
          archivedAt: null,
        },
        select: { name: true, spawnKey: true },
      });
      if (!bot || recruitingBotKey(bot) !== "main")
        throw new Error("The role lead manages personal skills.");
      if (input.operation === "list") {
        const rows = await deps.prisma.agentSkill.findMany({
          where: {
            spaceId: turn.actor.spaceId,
            userId: turn.actor.userId,
            source: "user",
            ...(roleId
              ? {
                  OR: [
                    { roleIds: { isEmpty: true } },
                    { roleIds: { has: roleId } },
                  ],
                }
              : {}),
          },
          select: {
            id: true,
            name: true,
            description: true,
            enabled: true,
            roleIds: true,
            revision: true,
          },
          orderBy: [{ name: "asc" }, { id: "asc" }],
          skip: input.offset ?? 0,
          take: 51,
        });
        return {
          skills: withoutRecruitingSkillCopies(rows.slice(0, 50)).map(
            ({ roleIds, ...skill }) => ({
              ...skill,
              roleScope: roleIds.length
                ? { kind: "selected", roleIds }
                : { kind: "all" },
            }),
          ),
          nextOffset: rows.length > 50 ? (input.offset ?? 0) + 50 : null,
        };
      }
      if (input.operation === "publish") {
        const message =
          input.procedureSource === "currentRequest"
            ? approval
            : await deps.prisma.message.findFirst({
                where: {
                  threadId: approval.threadId,
                  seq: { lt: approval.seq },
                  ...(approval.replyToMessageId
                    ? { id: approval.replyToMessageId }
                    : {}),
                  role: { in: ["user", "bot"] },
                },
                orderBy: { seq: "desc" },
                include: humanMessageInclude,
              });
        const blocks = message?.blocks;
        if (
          !message ||
          !Array.isArray(blocks) ||
          (input.procedureSource === "approvedProposal" &&
            (message.role !== "bot" ||
              !message.botId ||
              message.externalTranscriptFor)) ||
          !blocks.some(
            (block) =>
              block &&
              typeof block === "object" &&
              !Array.isArray(block) &&
              block.kind === "text" &&
              typeof block.text === "string" &&
              block.text.includes(input.procedureQuote),
          )
        ) {
          throw new Error(
            "Quote the complete procedure from the recruiter's message or the proposal they approved in that chat.",
          );
        }
        const content = buildSkillMd({
          name: input.name,
          description: input.description,
          body: input.procedureQuote,
          frontmatter: {
            approvalMessageId: approval.id,
            procedureMessageId: message.id,
          },
        });
        return publication(
          await skills.create(turn.actor, {
            roleScope: input.roleScope,
            content,
          }),
        );
      }
      if (input.operation === "author")
        return publication(await skills.create(turn.actor, input));
      const current = await skills.get(turn.actor, { skillId: input.skillId });
      if (
        current.readOnly ||
        (roleId &&
          current.roleScope.kind === "selected" &&
          !current.roleScope.roleIds.includes(roleId))
      )
        throw new Error(
          "This personal skill is outside the role's management scope.",
        );
      if (input.operation === "remove")
        return skills.remove(turn.actor, input.skillId, input.expectedRevision);
      return publication(await skills.update(turn.actor, input));
    },
  };
}
