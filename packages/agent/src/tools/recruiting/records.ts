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
import { accountSpend } from "@rakazo/domain/billing"
import { clearRecruitingFailedSend, executeNativeRecruitingShortlist, executeRecruitingCrmBinding, executeRecruitingRemindersTool, readRecruitingToday, getRecruitingCrmTarget, readRoleDecisionPeople } from "@rakazo/domain/roles"
import { executeRecruitingNotesTool, updateRecruitingContactTags } from "@rakazo/domain/candidates"
import { markRecruitingThreadHandled } from "@rakazo/domain/mail";
import { archiveMailMaterial } from "@rakazo/adapters/modules/archive-mail-material";
import {
  readCandidateMailDisposition,
  resolveMailMaterials,
} from "@rakazo/adapters/modules/candidate-mail-disposition";
import { readMailFiles } from "@rakazo/adapters/modules/candidate-mail-files";
import { readCandidateMailMaterials } from "@rakazo/adapters/modules/candidate-mail-materials";
import { sharingEvidence } from "@rakazo/adapters/modules/material-sharing";
import {
  confirmCandidateAddress,
  listCandidateContactAddresses,
} from "@rakazo/adapters/modules/recruiting/candidates/candidate-contact-address";
import {
  executeRecruitingProfilesTool,
  RecruitingProfileError,
} from "@rakazo/adapters/modules/recruiting/candidates/profiles";
import { verifyRoleCrmDecisionKeys } from "@rakazo/adapters/modules/recruiting-tools";
import type { ActionToolDefinition, ToolCall, ToolOutput } from "../../../tools/_kit/contract.js";
import { asRequest, recruitingToolText } from "./definition.js";
import { withEffect } from "./effects.js";
import { recruitingToolError } from "../../../tools/errors.js";
import type { RecruitingToolDeps, RecruitingTurn } from "./turn.js";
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
  async function shortlistOne(args: Record<string, unknown>, call: ToolCall, turn: RecruitingTurn): Promise<ToolOutput> {
      const { actor, context } = turn;
      if (typeof args.roleId === "string" && typeof args.candidateKey === "string") {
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
    }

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
          throw new Error("Candidate materials are filed in their role's own conversation; Kruit hands the request to it.");
        return archiveMailMaterial(deps, turn, call, roleId, input);
      }
      const roleId = turn.thread.activeRecruitingRoleId;
      if (roleId && (input.operation === "create" || input.operation === "list")) {
        // allowed-gate: security — the same recruiter and bot may work on several roles.
        if (input.roleId && input.roleId !== roleId)
          throw new Error("Read or save notes in the selected person's role conversation.");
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
      const { actor, thread } = await loadTurn(deps, call);
      const input = RecruitingRemindersToolInputSchema.parse(args);
      if (input.operation === "today") {
        const roleId = thread.activeRecruitingRoleId;
        if (roleId && input.roleId && input.roleId !== roleId)
          throw new Error("Read Today in the selected role.");
        return readRecruitingToday(deps.prisma, actor, { roleId: roleId ?? input.roleId, replyCursor: input.replyCursor });
      }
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
      const turn = await loadTurn(deps, call);
      const roleId = args.roleId;
      // allowed-gate: security — resolve identities only in the selected role.
      if (typeof roleId !== "string" || roleId !== turn.thread.activeRecruitingRoleId)
        throw new Error("Use the selected role's conversation for shortlist changes.");
      // Any set at once (plan 12-20 "名单 shortlist"): each person is the one-person write under
      // its own effect key, with their current state read here, so a repeat changes nobody twice
      // and one person's failure is a fact beside the others' results.
      if (Array.isArray(args.candidateKeys)) {
        const { candidateKeys, candidateKey: _one, expectedRevision: _rev, ...rest } = args;
        const keys = [...new Set(candidateKeys.filter((key): key is string => typeof key === "string"))];
        const rows = await readRoleDecisionPeople(deps.prisma, turn.actor, roleId, keys);
        const revisions = new Map(rows.map((row) => [row.requestedKey, row.revision]));
        const results: unknown[] = [];
        const notChanged: { candidateKey: string; error: string }[] = [];
        for (const key of keys) {
          const revision = revisions.get(key);
          if (revision === undefined) {
            notChanged.push({ candidateKey: key, error: "No saved person with this candidateKey in the role." });
            continue;
          }
          try {
            results.push(
              await shortlistOne(
                { ...rest, candidateKey: key, expectedRevision: revision },
                { ...call, invocationId: `${call.invocationId}:${key}` },
                turn,
              ),
            );
          } catch (error) {
            notChanged.push({ candidateKey: key, error: error instanceof Error ? error.message : String(error) });
          }
        }
        return { kind: "saved", results, notChanged } as unknown as ToolOutput;
      }
      return shortlistOne(args, call, turn);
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
