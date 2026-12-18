import {
  hasReadableResumeSource,
  needsResumeReview,
  RecruitingCrmTargetToolInputSchema,
  RecruitingNotesToolInputSchema,
  RecruitingProfilesToolInputSchema,
  RecruitingRemindersToolInputSchema,
  readArchiveSource,
  resumeProfileInputSchema,
  UpdateRecruitingContactTagsInput,
} from "@rakazo/contracts";
import {
  accountSpend,
  clearRecruitingFailedSend,
  executeNativeRecruitingShortlist,
  executeRecruitingCrmBinding,
  executeRecruitingNotesTool,
  executeRecruitingRemindersTool,
  readRecruitingToday,
  getRecruitingCrmTarget,
  markRecruitingThreadHandled,
  updateRecruitingContactTags,
} from "@rakazo/db";
import { archiveMailMaterial } from "../../../archive-mail-material.js";
import {
  accountSendingAddress,
  claimFreeSendingAddress,
  FreeAddressRefused,
} from "../../../instantly-senders.js";
import { freeAddressRequest } from "../../../mailbox-orders.js";
import {
  readCandidateMailDisposition,
  resolveMailMaterials,
} from "../../../candidate-mail-disposition.js";
import { readMailFiles } from "../../../candidate-mail-files.js";
import { readCandidateMailMaterials } from "../../../candidate-mail-materials.js";
import { sharingEvidence } from "../../../material-sharing.js";
import {
  confirmCandidateAddress,
  listCandidateContactAddresses,
} from "../../../recruiting/candidates/candidate-contact-address.js";
import {
  executeRecruitingProfilesTool,
  RecruitingProfileError,
} from "../../../recruiting/candidates/profiles.js";
import { verifyRoleCrmDecisionKeys } from "../../../recruiting-tools.js";
import type { ActionToolDefinition, ToolCall, ToolOutput } from "../contract.js";
import { asRequest, recruitingToolText } from "./definition.js";
import { withEffect } from "./effects.js";
import { recruitingToolError } from "./errors.js";
import type { RecruitingToolDeps } from "./turn.js";
import { loadTurn } from "./turn.js";

// The recruiter's own records: notes, reminders, saved profiles, the shortlist and the CRM
// destination. Each `run` is the executor's case for that tool (applyToolNow), moved: the same
// service, no card (P17: internal bookkeeping). A write whose service keeps its receipt with its
// records (shortlist, CRM binding) has an effect row; the others keep no row, as nothing reads
// one: the call's result in the Pi session is its record (step 16 class D).

type Run = (args: Record<string, unknown>, call: ToolCall) => Promise<ToolOutput>;

function guarded(name: string, run: Run): Run {
  return async (args, call) => {
    try {
      return await run(args, call);
    } catch (error) {
      throw recruitingToolError(name, call, args.operation, error);
    }
  };
}

function internal(name: string, run: Run): ActionToolDefinition {
  return {
    name,
    ...recruitingToolText(name),
    family: "recruiting",
    effect: "internal",
    run: guarded(name, run),
  };
}

export function recordTools(
  deps: RecruitingToolDeps,
  disabled: ReadonlySet<string>,
): ActionToolDefinition[] {
  const actorOf = async (call: ToolCall) => (await loadTurn(deps, call)).actor;
  return [
    {
      name: "recruiting_account_spending",
      ...recruitingToolText("recruiting_account_spending"),
      family: "recruiting",
      effect: "read",
      async run(_args, call) {
        const now = new Date();
        const userId = call.scope.userId;
        const spend = await (deps.readAccountSpend
          ? deps.readAccountSpend(userId, now)
          : accountSpend(deps.prisma, userId, now));
        const resetsAt = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1));
        return {
          scope: "account",
          period: "calendar_month_utc",
          currency: "USD",
          monthly: spend
            ? {
                ...spend,
                remainingUsd: Number(Math.max(0, spend.capUsd - spend.spentUsd).toFixed(4)),
                resetsAt: resetsAt.toISOString(),
              }
            : null,
        };
      },
    },
    // One write with the Home setup and Usage pages (onboarding.claimAddress).
    internal("recruiting_sending_address", async (args, call) => {
      const actor = await actorOf(call);
      if (args.operation === "claim") {
        if (!deps.jobs) throw new Error("Sending addresses cannot be requested here.");
        const firstName = typeof args.firstName === "string" ? args.firstName.trim() : "";
        const lastName = typeof args.lastName === "string" ? args.lastName.trim() : "";
        if (!firstName) return { error: "claim needs the recruiter's confirmed firstName." };
        try {
          const request = await claimFreeSendingAddress({ prisma: deps.prisma, jobs: deps.jobs }, actor, {
            firstName,
            lastName,
          });
          return { request };
        } catch (error) {
          if (error instanceof FreeAddressRefused) return { refused: error.reason, fact: error.message };
          throw error;
        }
      }
      return {
        address: await accountSendingAddress(deps.prisma, actor),
        request: await freeAddressRequest(deps.prisma, actor.userId),
      };
    }),
    internal("recruiting_notes", async (args, call) => {
      const turn = await loadTurn(deps, call);
      const input = RecruitingNotesToolInputSchema.parse(args);
      const actor = turn.actor;
      if (
        input.operation === "confirm_contact_address" ||
        input.operation === "list_contact_addresses"
      ) {
        const roleId = turn.thread.activeRecruitingRoleId;
        if (!roleId) throw new Error("Confirm the address in the selected person's role.");
        if (input.operation === "list_contact_addresses")
          return listCandidateContactAddresses(deps.prisma, actor, roleId, input.candidateKey);
        return confirmCandidateAddress(
          deps.prisma,
          actor,
          { roleId, threadId: turn.thread.id, runId: turn.run.id },
          input,
        );
      }
      if (
        input.operation === "resolve_mail_materials" ||
        input.operation === "read_mail_disposition"
      ) {
        const roleId = turn.thread.activeRecruitingRoleId;
        if (!roleId) throw new Error("Read and resolve mail in its assigned role conversation.");
        return input.operation === "resolve_mail_materials"
          ? resolveMailMaterials(deps.prisma, turn, roleId, input)
          : {
              disposition: await readCandidateMailDisposition(deps.prisma, actor, {
                roleId,
                ...input,
              }),
            };
      }
      if (input.operation === "list_materials") {
        if (!turn.thread.activeRecruitingRoleId)
          throw new Error("Read materials in their assigned role conversation.");
        const materials = await readCandidateMailMaterials(deps.prisma, actor, {
          roleId: turn.thread.activeRecruitingRoleId,
          candidateKeys: input.candidateKeys,
        });
        const pending = materials.items.flatMap((item) =>
          item.materialReceiptId && hasReadableResumeSource(item) && needsResumeReview(item.resumeProfile)
            ? [item.materialReceiptId] : [],
        );
        const receipts = pending.length ? await deps.prisma.externalEffect.findMany({
          where: { id: { in: pending }, spaceId: actor.spaceId, status: "completed",
            kind: "recruiting_mail_material", run: { userId: actor.userId, threadId: turn.thread.id } },
          select: { id: true, request: true },
        }) : [];
        const resumesToReview = receipts.flatMap((row) => {
          const source = readArchiveSource(row.request);
          return source ? [{materialReceiptId: row.id, archiveInput: {...source, reviewReceiptId: row.id}}] : [];
        });
        return { ...(resumesToReview.length ? {resumeProfileInputSchema, resumesToReview} : {}), ...materials,
          sharingEvidence: sharingEvidence(materials.items), surface: "role_candidate_profile" };
      }
      if (input.operation === "tag_contacts") {
        // The Contacts page's own write (recruiting.contacts.updateTags); its row trigger
        // refreshes the open page.
        const { operation: _, ...fields } = input;
        await updateRecruitingContactTags(
          deps.prisma,
          actor,
          UpdateRecruitingContactTagsInput.parse(fields),
        );
        return { tagged: input.personKeys.length, added: input.add ?? [], removed: input.remove ?? [] };
      }
      if (input.operation === "read_mail_files") return readMailFiles(deps, turn, input);
      if (input.operation === "archive_material") {
        const roleId = turn.thread.activeRecruitingRoleId;
        if (!roleId)
          throw new Error("File candidate materials in their assigned role conversation.");
        return archiveMailMaterial(deps, turn, call, roleId, input);
      }
      const roleId = turn.thread.activeRecruitingRoleId;
      if (roleId && (input.operation === "create" || input.operation === "list")) {
        if (input.roleId && input.roleId !== roleId)
          throw new Error("Open the selected role to read or write its candidate notes.");
        const result = await executeRecruitingNotesTool(deps.prisma, actor, call.scope.botId, {
          ...input,
          roleId,
        });
        if (deps.webOrigin && turn.thread.groupId) {
          const notesPage = (note: { id: string; candidateKey: string }) => {
            const url = new URL(
              `/app/g/${encodeURIComponent(turn.thread.groupId!)}`,
              deps.webOrigin,
            );
            url.searchParams.set("view", "contacts");
            url.searchParams.set("detail", "notes." + note.candidateKey);
            url.searchParams.set("note", note.id);
            return { ...note, notesPage: url.href };
          };
          if ("items" in result) return { items: result.items.map(notesPage) };
          if ("candidateKey" in result) return notesPage(result);
        }
        return result;
      }
      return executeRecruitingNotesTool(
        deps.prisma,
        actor,
        call.scope.botId,
        input,
        roleId ?? undefined,
      );
    }),
    internal("recruiting_reminders", async (args, call) => {
      const actor = await actorOf(call);
      const input = RecruitingRemindersToolInputSchema.parse(args);
      // The same Today list Home shows, so Kruit reports the count the recruiter sees.
      if (input.operation === "today") return readRecruitingToday(deps.prisma, actor);
      if (input.operation === "mark_handled") {
        await markRecruitingThreadHandled(deps.prisma, actor, input);
        return { ok: true };
      }
      if (input.operation === "clear_failed_send") {
        await clearRecruitingFailedSend(deps.prisma, actor, input.effectId);
        return { ok: true };
      }
      return executeRecruitingRemindersTool(deps.prisma, actor, call.scope.botId, input);
    }),
    // Stores a lookup this run already made.
    internal("recruiting_profiles", async (args, call) => {
      const actor = await actorOf(call);
      try {
        return (await executeRecruitingProfilesTool(
          deps.prisma,
          actor,
          call.operationId,
          RecruitingProfilesToolInputSchema.parse(args),
        )) as ToolOutput;
      } catch (error) {
        if (error instanceof RecruitingProfileError) throw new Error(error.message);
        throw error;
      }
    }),
    // Page, rows and effect commit together in the service's transaction.
    internal("recruiting_shortlist", async (args, call) => {
      const { actor, thread, context } = await loadTurn(deps, call);
      if (
        typeof args.roleId === "string" &&
        args.roleId === thread.activeRecruitingRoleId &&
        typeof args.candidateKey === "string"
      ) {
        await verifyRoleCrmDecisionKeys(deps, actor, args.roleId, [args.candidateKey], context);
      }
      const request = asRequest(args);
      return withEffect(
        call,
        "recruiting_shortlist",
        request,
        async (effect) =>
          (await executeNativeRecruitingShortlist(
            deps.prisma,
            actor,
            {
              runId: call.operationId,
              threadId: call.scope.threadId,
              botId: call.scope.botId,
              effectId: effect.effectId,
              effectRequest: effect.request,
            },
            args,
          )) as ToolOutput,
        { atomic: deps.prisma },
      );
    }),
    internal("recruiting_crm_target", async (args, call) => {
      const actor = await actorOf(call);
      const input = RecruitingCrmTargetToolInputSchema.parse(args);
      if (input.operation === "read")
        return getRecruitingCrmTarget(deps.prisma, actor, {
          runId: call.operationId,
          roleId: input.roleId,
        });
      // A bot can keep reading its CRM destination with binding turned off.
      if (disabled.has("recruiting_crm_bind"))
        throw new Error("This tool is disabled for this bot.");
      // The binding and its receipt commit together in the service's transaction.
      return withEffect(
        call,
        "recruiting_crm_target",
        asRequest(args),
        async (effect) =>
          (await executeRecruitingCrmBinding(
            deps.prisma,
            actor,
            {
              runId: call.operationId,
              threadId: call.scope.threadId,
              botId: call.scope.botId,
              effectId: effect.effectId,
              effectRequest: effect.request,
            },
            input,
          )) as ToolOutput,
        { atomic: deps.prisma },
      );
    }),
  ];
}
