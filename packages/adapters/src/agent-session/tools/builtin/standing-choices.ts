import { routineJobKey } from "@rakazo/adapter-kit";
import { MeetingLinkProviderSchema } from "@rakazo/contracts";
import { listStandingChoices, removeStandingChoice, setMeetingLinkChoice } from "@rakazo/db";
import { builtinAgentTools } from "../../../builtin-tools.js";
import { memoryDisplayPath } from "../../../memory/memory-paths.js";
import type { ToolDefinition } from "../contract.js";
import { defineBuiltin, sourceTool } from "./define.js";
import type { BuiltinServices } from "./services.js";

/**
 * The recruiter's standing choices, the same business read Settings shows: don't-ask-again send
 * choices, routines and the account preferences file, each with its role. The agent may remove
 * an approval or a routine when the recruiter takes it back; only a card answer creates an
 * approval (P17), and a preference is edited with the memory tool. The meeting tool is set
 * through the same write as Settings.
 */
export function standingChoiceTools(services: BuiltinServices): ToolDefinition[] {
  return [
    defineBuiltin(
      sourceTool(builtinAgentTools, "standing_choices"),
      "internal",
      async (args, call) => {
        const { run } = await services.operation(call);
        const actor = { spaceId: run.spaceId, userId: run.userId };
        if (args.action === "remove") {
          const id = typeof args.id === "string" ? args.id : "";
          if (!id) return { error: "remove needs the id from list." };
          const removed = await removeStandingChoice(services.deps.prisma, actor, id, (routineId) =>
            services.deps.jobs.cancel(routineJobKey(routineId)),
          );
          return removed
            ? { removed: { kind: removed, id } }
            : { error: `No standing choice ${id} of this recruiter.` };
        }
        if (args.action === "meeting_link") {
          const provider = MeetingLinkProviderSchema.safeParse(args.meetingLink);
          if (!provider.success) return { error: "meeting_link needs meetingLink google_meet or zoom." };
          return { meetingLink: await setMeetingLinkChoice(services.deps.prisma, actor, provider.data) };
        }
        const choices = await listStandingChoices(services.deps.prisma, actor);
        return {
          ...choices,
          // Paths as the memory tool names them; a role's file is edited in that role's chat.
          preferences: choices.preferences.map(({ roleTitle, groupId, path, content }) => ({
            roleTitle,
            path: memoryDisplayPath(groupId ? "group" : "user", path),
            content,
          })),
        };
      },
    ),
  ];
}
