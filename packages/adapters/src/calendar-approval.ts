import { createHash } from "node:crypto";
import { stableJsonValue } from "@rakazo/core/node/approval-effect-key";
import { z } from "zod";

const Snapshot = z
  .object({
    uid: z.string().min(1),
    title: z.string().optional(),
    name: z.string().optional(),
    description: z.string().optional(),
    eventTypeId: z.number().int().positive(),
    start: z.iso.datetime({ offset: true }),
    end: z.iso.datetime({ offset: true }),
    status: z.enum(["accepted", "pending"]),
    attendees: z.array(z.record(z.string(), z.unknown())).min(1),
    hosts: z.array(z.record(z.string(), z.unknown())).min(1),
    location: z.unknown().optional(),
    meetingUrl: z.unknown().optional(),
    bookingFieldsResponses: z.unknown().optional(),
    metadata: z.unknown().optional(),
    recurringEventId: z.unknown().optional(),
  })
  .refine((value) => Date.parse(value.end) > Date.parse(value.start));
const CalendarApprovalEvidenceSchema = z.strictObject({
  kind: z.literal("cal_booking_original"),
  version: z.literal(1),
  route: z.strictObject({
    connectorId: z.literal("mcp"),
    resourceId: z.string().min(1),
    resourceRevision: z.number().int(),
    toolName: z.enum(["reschedule_booking", "cancel_booking"]),
  }),
  requestHash: z.string().regex(/^[a-f0-9]{64}$/),
  snapshot: Snapshot,
});
export type CalendarApprovalEvidence = z.infer<typeof CalendarApprovalEvidenceSchema>;
export const calendarEvidenceHash = (value: unknown) =>
  createHash("sha256").update(stableJsonValue(value)).digest("hex");
