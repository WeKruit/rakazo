import { type AgentSkill, PersonalSkillsToolInput } from "@rakazo/contracts";
import { buildSkillMd, recruitingBotKey } from "@rakazo/core";
import {
  humanMessageInclude,
  isNativeHumanMessage,
  originalRecruiterMessageId,
  roleSourceNonce,
  type SourceMessage,
} from "@rakazo/db";
import { readSkillConversation } from "@rakazo/domain/accounts";
import { createPersonalSkillsService } from "@rakazo/adapters/modules/personal-skills";
import type { ActionToolDefinition } from "../../../tools/_kit/contract.js";
import { recruitingToolText } from "./definition.js";
import { loadTurn, type RecruitingToolDeps } from "./turn.js";

const containsRequest = (source: SourceMessage | null, quote: string): source is SourceMessage =>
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

function publication({ id, name, description, roleScope, enabled, revision }: AgentSkill) {
  return { id, name, description, roleScope, enabled, revision };
}

export function personalSkillsTool(deps: RecruitingToolDeps): ActionToolDefinition {
  const skills = createPersonalSkillsService(deps.prisma);
  return {
    name: "recruiting_personal_skills",
    ...recruitingToolText("recruiting_personal_skills"),
    family: "recruiting",
    effect: "internal",
    async run(args, call) {
      const input = PersonalSkillsToolInput.parse(args);
      const turn = await loadTurn(deps, call);
      const { roleId, accountWide, management } = await readSkillConversation(
        deps.prisma,
        turn.actor,
        turn.thread.id,
      );
      if (
        (!roleId && !accountWide) ||
        !turn.run.sourceMessageId ||
        !["user", "bot_message"].includes(turn.run.trigger)
      ) {
        // allowed-gate: security — mail, web pages and wakes never write a skill.
        throw new Error(
          `Skills change only in a run started by the recruiter's own message in a role or Kruit; this run started from ${turn.run.trigger}, so nothing was saved (text from mail, web pages or wakes never becomes a skill).`,
        );
      }
      // The agent saves the procedures it works out itself (user 12-19 16:27: a general agent that
      // makes its own skills), so only publish, which copies the recruiter's own wording, matches
      // that wording against their message. Every operation still runs only on a recruiter's own
      // request, never on candidate mail or a routine (security, Development standard 12).
      const recruiterRequest = async (messageId: string, quote: string) => {
        const source = await deps.prisma.message.findFirst({
          where: { id: messageId, threadId: turn.thread.id },
          include: humanMessageInclude,
        });
        if (!containsRequest(source, quote))
          throw new Error("Quote the recruiter's original request.");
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
          if (!containsRequest(global, quote))
            throw new Error("The original request in Kruit does not match.");
          return global;
        }
        if (
          turn.run.trigger !== "user" ||
          source.clientNonce?.startsWith(roleSourceNonce(""))
        ) {
          throw new Error("This source is not a recruiter's personal skill request.");
        }
        return source;
      };
      const messageId = input.operation === "publish" ? turn.turnMessage?.id : turn.run.sourceMessageId;
      if (!messageId) throw new Error("Quote the recruiter's original request.");
      if (messageId !== turn.run.sourceMessageId) await recruiterRequest(turn.run.sourceMessageId, "");
      const approval = await recruiterRequest(messageId, input.operation === "publish" ? input.sourceQuote : "");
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
        const contains = input.query?.replace(/[\\%_]/g, "\\$&");
        const match = { contains, mode: "insensitive" as const };
        const rows = await deps.prisma.agentSkill.findMany({
          where: contains
            ? { AND: [management, { OR: [{ name: match }, { description: match }] }] }
            : management,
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
          skills: rows.slice(0, 50).map(({ roleIds, ...skill }) => ({
            ...skill,
            roleScope: roleIds.length ? { kind: "selected", roleIds } : { kind: "all" },
          })),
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
                  ...(approval.replyToMessageId ? { id: approval.replyToMessageId } : {}),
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
            (message.role !== "bot" || !message.botId || message.externalTranscriptFor)) ||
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
          frontmatter: { approvalMessageId: approval.id, procedureMessageId: message.id },
        });
        return publication(
          await skills.create(turn.actor, { roleScope: input.roleScope, content }),
        );
      }
      if (input.operation === "author") return publication(await skills.create(turn.actor, input));
      if (input.operation === "remove")
        return skills.remove(turn.actor, input.skillId, input.expectedRevision);
      return publication(await skills.update(turn.actor, input));
    },
  };
}
