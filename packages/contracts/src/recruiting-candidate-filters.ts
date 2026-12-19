import * as z from "zod";
import { RecruitingCandidateRankingGroupSchema } from "./recruiting-candidate-ranking.js";
import { RecruitingId } from "./recruiting-identifiers.js";

const Text = z.string().trim().min(1);

export const ListRecruitingCandidatesInput = z.strictObject({
  roleId: RecruitingId,
  cursor: Text.optional(),
  limit: z.number().int().min(1).max(200).optional(),
  /** Rows to skip for a numbered page; a cursor takes precedence. */
  offset: z.number().int().min(0).max(6000).optional(),
  query: z.string().max(240).optional(),
  shortlisted: z.boolean().optional(),
  shortlistedSince: z.iso.datetime().optional(),
  sourceEffectId: RecruitingId.optional(),
  /** One search on the role (a returned `searches` id), "latest" for the newest, "all" for everyone. */
  search: RecruitingId.optional(),
  rankingGroup: RecruitingCandidateRankingGroupSchema.optional(),
  sort: z.enum(["name", "recent", "rank", "tier", "score", "ranking"]).optional(),
  /** The person's one server-computed state for the role's current requirements. */
  state: z.enum(["verified", "pending", "ineligible"]).optional(),
  /** A sourced candidate, or a contact the recruiter added (such as the stage test contacts). */
  kind: z.enum(["candidate", "contact"]).optional(),
  /** Shown in one of the role chat's lists. */
  shownInChat: z.boolean().optional(),
  /** Counted toward the role's current find-N request. */
  counted: z.boolean().optional(),
  /** The recruiter's own stars in this role (or kept warm); "no_next_step": with no open reminder. */
  starred: z.enum(["any", "no_next_step"]).optional(),
});
export type ListRecruitingCandidatesInput = z.infer<typeof ListRecruitingCandidatesInput>;

/**
 * Counts over every saved person of the role, returned with each read of its people so no agent,
 * page or reviewer counts names itself (round Q 12-10: "Strong (27)" over 28 names, 74 distinct
 * people called repeats, Results rows nobody could name). Computed from the same per-person state
 * the filters above use.
 */
export const RolePeopleCountsSchema = z.strictObject({
  /** Every saved row of the role, as Results counts them. */
  total: z.number().int().nonnegative(),
  candidates: z.number().int().nonnegative(),
  contacts: z.number().int().nonnegative(),
  /** Of the contacts, the names of the shared stage's test contacts the product adds to every role (P17). */
  stageTestContacts: z.array(z.string()).min(1).optional(),
  /**
   * People who count toward a find-N request under the one count rule (P5): a confirmed current
   * must-have, or Strong/Promising with none contradicted. Not "verified": countedUnconfirmed of
   * them may lack confirmation (round BI 12-11: a field named verified was reported as 已核实).
   */
  qualifying: z.number().int().nonnegative(),
  /**
   * Saved candidates who do not count: a lower grade, or a hard requirement the recruiter wants
   * confirmed is unconfirmed. Not "pending": only a running check changes them on its own, and
   * agents reported a field named pending as people "still being verified" when none were (rounds
   * BA, BM, BQ 12-11/12).
   */
  notCounting: z.number().int().nonnegative(),
  ineligible: z.number().int().nonnegative(),
  /** The counted people (countedForRequest) by the search's first grade; "ungraded" when it gave none. */
  countedByGrade: z.record(z.string(), z.number().int().nonnegative()),
  shownInChat: z.number().int().nonnegative(),
  qualifyingNotShownInChat: z.number().int().nonnegative(),
  countedForRequest: z.number().int().nonnegative(),
  /**
   * Qualifying people who do not count toward the current request (credited to an earlier one or
   * shown before it), so total = countedForRequest + qualifyingOutsideRequest + notCounting +
   * ineligible + contacts (prod 12-13: Kruit summed 34 + 25 + 1 = 60 against 67 Results rows and
   * could not say who the other 7 were).
   */
  qualifyingOutsideRequest: z.number().int().nonnegative(),
  /**
   * Counted people with a current hard requirement the evidence leaves unconfirmed: they count
   * because the search graded them and nothing contradicts it (user decision 12-10 16:01: the
   * count stays, the role says how many of it are unconfirmed; maintainer 12-19: any grade counts).
   */
  countedUnconfirmed: z.number().int().nonnegative(),
  /** Counted people with every current hard requirement confirmed and no check still running. */
  countedConfirmed: z.number().int().nonnegative(),
  /**
   * The countedUnconfirmed people in groups by the exact set of current hard requirements each
   * leaves unconfirmed, every person in one group, so any sum over groups is a count of distinct
   * people (rounds BA–BB 12-11: agents counted names themselves; round BJ: a per-requirement map
   * summed to 35 where 31 people lacked something, one person missing two).
   */
  countedUnconfirmedByMissing: z
    .array(z.strictObject({ missing: z.array(z.string()).min(1), people: z.number().int().positive() }))
    .optional(),
  /**
   * Why the notCounting people do not count: by the search's first grade, and in disjoint groups by
   * the current hard requirements each leaves unconfirmed (round BR 12-12: with only a total, Kruit
   * told the recruiter 82 people "do not meet the requirements" when their language was unconfirmed).
   */
  notCountingByGrade: z.record(z.string(), z.number().int().nonnegative()).optional(),
  /**
   * For each current hard requirement, how many distinct counted (countedLacking) or not-counting
   * (notCountingLacking) people leave it unconfirmed. One person lacking two requirements is in
   * both entries, so these never sum to a total; the totals are countedUnconfirmed and notCounting
   * (rounds BO, BS, BT 12-12: agents derived "N lack X" from the groups and got it wrong).
   */
  countedLacking: z.record(z.string(), z.number().int().positive()).optional(),
  /**
   * For each current hard requirement, how many distinct counted people have its language check
   * still running; they are in no Lacking or Unconfirmed figure until the check lands (round DE
   * 12-13: a role reported "24 lack 中英流利" eight seconds before 14 of those checks confirmed it).
   */
  countedBeingChecked: z.record(z.string(), z.number().int().positive()).optional(),
  notCountingLacking: z.record(z.string(), z.number().int().positive()).optional(),
  notCountingByMissing: z
    .array(z.strictObject({ missing: z.array(z.string()).min(1), people: z.number().int().positive() }))
    .optional(),
  /**
   * How many ineligible candidates each reason rules out, as their qualification records it (a
   * contradicted hard requirement). With notCountingByMissing, it says which requirement holds the
   * most people back when the recruiter is asked whether to relax or change one.
   */
  ineligibleBecause: z.record(z.string(), z.number().int().positive()).optional(),
  /** Distinct LinkedIn profiles among the saved rows. */
  distinctLinkedIn: z.number().int().nonnegative(),
});
export type RolePeopleCounts = z.infer<typeof RolePeopleCountsSchema>;
