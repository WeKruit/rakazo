import * as z from "zod";

/**
 * Blind labelling of a test role's people by WeKruit staff (the holdout set candidate-evaluation
 * changes are promoted on, docs/superpowers/plans/2026-12-14-candidate-evaluation.md). A label set
 * freezes the people a role's Results held at one moment; each labeller sees them in their own
 * shuffled order with only the profile, never the search's grade, score, reasons or rank. Labels are
 * evaluation data: they never reach the role, its search or its ranking.
 */
export const AdminLabelGrade = z.enum(["A", "B", "C", "D"]);
export type AdminLabelGrade = z.infer<typeof AdminLabelGrade>;

const Id = z.string().min(1).max(200);

export const AdminLabelRoleSchema = z.object({
  roleId: Id,
  title: z.string(),
  /** People in the role's Results now. */
  people: z.number().int().nonnegative(),
  createdAt: z.string(),
});
export type AdminLabelRole = z.infer<typeof AdminLabelRoleSchema>;

export const AdminLabelSetSummarySchema = z.object({
  id: z.uuid(),
  roleId: Id,
  title: z.string(),
  frozenAt: z.string(),
  people: z.number().int().nonnegative(),
  /** People the caller has labelled. */
  labelled: z.number().int().nonnegative(),
});
export type AdminLabelSetSummary = z.infer<typeof AdminLabelSetSummarySchema>;

export const AdminLabelOverviewSchema = z.object({
  sets: z.array(AdminLabelSetSummarySchema),
  /** Staff test roles with people in Results that have no label set yet, newest first. */
  roles: z.array(AdminLabelRoleSchema),
});
export type AdminLabelOverview = z.infer<typeof AdminLabelOverviewSchema>;

const Job = z.object({
  title: z.string().nullable(),
  company: z.string().nullable(),
  dates: z.string().nullable(),
  description: z.string().nullable(),
});
const School = z.object({ school: z.string().nullable(), degree: z.string().nullable() });

export const AdminLabelPersonSchema = z.object({
  candidateKey: Id,
  name: z.string().nullable(),
  headline: z.string().nullable(),
  location: z.string().nullable(),
  linkedinUrl: z.string().nullable(),
  summary: z.string().nullable(),
  skills: z.array(z.string()),
  experience: z.array(Job),
  education: z.array(School),
  label: z
    .object({ grade: AdminLabelGrade, reason: z.string(), changeMind: z.string().nullable() })
    .nullable(),
});
export type AdminLabelPerson = z.infer<typeof AdminLabelPersonSchema>;

export const AdminLabelSetSchema = z.object({
  id: z.uuid(),
  title: z.string(),
  frozenAt: z.string(),
  /** The role's requirements as saved when the set was frozen, in the recruiter's terms. */
  requirements: z.array(z.object({ text: z.string(), hard: z.boolean() })),
  preferences: z.array(z.string()),
  /** In the caller's own shuffled order. */
  people: z.array(AdminLabelPersonSchema),
});
export type AdminLabelSet = z.infer<typeof AdminLabelSetSchema>;

export const AdminFreezeLabelSetInput = z.object({ roleId: Id });
export const AdminLabelSetInput = z.object({ setId: z.uuid() });
export const AdminSaveLabelInput = z.object({
  setId: z.uuid(),
  candidateKey: Id,
  grade: AdminLabelGrade,
  reason: z.string().trim().min(1).max(1000),
  changeMind: z.string().trim().max(1000).optional(),
});
export type AdminSaveLabelInput = z.infer<typeof AdminSaveLabelInput>;
