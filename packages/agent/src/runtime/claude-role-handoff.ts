import { isDeepStrictEqual } from "node:util";
import { RecruitingCandidateNoteSchema, RecruitingCandidateSubsetResultSchema, type RecruitingCandidateSubsetResult } from "@rakazo/contracts";
import { z } from "zod";
import type { RoleSource } from "@rakazo/adapters/modules/recruiting/roles/role-start";

type RequestSource = RoleSource & { words?: string };

interface Handoff {
  address: string;
  source: RequestSource;
  opening: boolean;
  callId?: string;
  receipt?: string;
}

/** A prepared role address and an accepted native delivery are separate facts. */
export class RoleHandoffs {
  private readonly requests: Handoff[] = [];

  prepare(address: string, source: RequestSource, opening = false) {
    // Multiple recruiter messages can reach one role in a turn. A retry selects the
    // same request again without losing its receipt or replacing another request.
    const index = this.requests.findIndex((item) =>
      item.address === address &&
      item.source.messageId === source.messageId &&
      item.source.originalRequestId === source.originalRequestId &&
      (source.materialRef || item.source.materialRef
        ? item.source.materialRef === source.materialRef
        : isDeepStrictEqual(item.source.materialMessageIds, source.materialMessageIds)),
    );
    const previous = index < 0 ? undefined : this.requests.splice(index, 1)[0];
    this.requests.push(previous ?? { address, source, opening });
  }

  private selected(address: string) {
    return this.requests.findLast((item) => item.address === address);
  }

  source(address: string) {
    const handoff = this.selected(address);
    return handoff?.receipt ? undefined : handoff?.source;
  }

  submitting(address: string, callId: string) {
    const handoff = this.selected(address);
    if (handoff && !handoff.receipt) handoff.callId = callId;
  }

  acknowledge(callId: string, receipt: string) {
    for (const entry of this.requests)
      if (entry.callId === callId) {
        entry.receipt = receipt;
        return entry.opening;
      }
    return false;
  }

  beforeStop() {
    const prepared = this.requests.filter((item) => !item.callId);
    const uncertain = this.requests.filter((item) => item.callId && !item.receipt);
    if (!prepared.length && !uncertain.length) return undefined;
    return [
      "Prepared role chats with no assignment sent yet:",
      ...prepared.map(({ address, source }) => JSON.stringify({
        address, recruiterMessageId: source.messageId, originalRequestId: source.originalRequestId,
      })),
      ...(uncertain.length ? ["A native send was submitted without a verified delivery receipt for these addresses: " + uncertain.map(({ address }) => address).join(", ") + "."] : []),
    ].join(" ");
  }
}

const savedNote = RecruitingCandidateNoteSchema.extend({ notesPage: z.url().optional() });
type NoteReceipt = Pick<z.infer<typeof savedNote>, "id" | "roleId" | "candidateKey" | "updatedAt" | "notesPage"> & {
  sourceMessageId: string;
  toolCallId: string;
  operation: "create" | "update";
};

/** One role run. The tool hook supplies the origin at invocation, never at report time. */
export function roleResults(address: string) {
  const subsets = new Map<string, { sourceMessageId?: string; result: RecruitingCandidateSubsetResult }>();
  const notes = new Map<string, NoteReceipt>();
  const deleted = new Set<string>();
  return {
    record(name: string, toolCallId: string, details: unknown, sourceMessageId?: string, args?: Record<string, unknown>) {
      if (name === "recruiting_candidates") {
        const subset = RecruitingCandidateSubsetResultSchema.safeParse(details);
        if (subset.success && address === `role-${subset.data.roleId}`)
          subsets.set(toolCallId, { sourceMessageId, result: subset.data });
        return;
      }
      if (name !== "recruiting_notes" || !args) return;
      const { operation } = args;
      if (operation === "delete" && typeof args.id === "string") {
        if (details && typeof details === "object" && "ok" in details && details.ok === true) deleted.add(args.id);
        return;
      }
      if (!sourceMessageId || (operation !== "create" && operation !== "update")) return;
      const note = savedNote.safeParse(details);
      if (!note.success) return;
      const { id, roleId, candidateKey, updatedAt, notesPage } = note.data;
      if (!roleId || address !== `role-${roleId}` ||
          (operation === "create" ? args.candidateKey !== candidateKey : args.id !== id)) return;
      notes.set(toolCallId, { sourceMessageId, toolCallId, operation, id, roleId, candidateKey, updatedAt, notesPage });
    },
    report(message: string, forwarded: readonly string[]) {
      const parts = [message];
      const members = [...subsets.values()].flatMap(({ sourceMessageId, result }) =>
        !sourceMessageId || forwarded.includes(sourceMessageId) ? [result] : [],
      );
      if (members.length) parts.push(
        "Candidate subset results from this role and turn, in completion order, with the members and count returned for each criterion.",
        JSON.stringify(members),
      );
      const receipts = [...notes.values()].filter(note => !deleted.has(note.id) && forwarded.includes(note.sourceMessageId));
      if (receipts.length) parts.push("Note writes at the recorded times, by source message and tool call.", JSON.stringify(receipts));
      return parts.join("\n\n");
    },
  };
}
