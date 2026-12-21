import type { SidebarBotState } from "@rakazo/contracts";

export type RecruitingChange = NonNullable<SidebarBotState["recruiting"]>;
export type RecruitingChangedPerson = NonNullable<RecruitingChange["person"]>;
type Listener = (change: RecruitingChange) => void;

const listeners = new Set<Listener>();

/**
 * The account stream forwards each recruiting data change (the recruiting tables announce their
 * own writes), so every open recruiting screen reads again, whoever wrote the rows. A change that
 * names a saved person lets a screen read just that person.
 */
export function publishRecruitingChange(change: RecruitingChange) {
  for (const listener of listeners) listener(change);
}

export function subscribeRecruitingChanges(listener: Listener) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/**
 * Tables a search writes many times a second while it streams people: their people reach the open
 * table from the frame itself, so the reads that count or list them refresh on a slower beat, and
 * account pages (contacts, mail, CRM) that do not show search results do not refresh for them
 * (round AL 12-10: every such write re-read every open page each second, ~600 statements/s at six
 * searches, and opening a role chat took 12-17 s). A search also saves each found person's full
 * profile (round AR: recruiting_saved_profiles was the busiest table outside this list).
 */
export const STREAMED_SEARCH_TABLES: ReadonlySet<string> = new Set([
  "recruiting_candidates",
  "recruiting_candidate_occurrences",
  "recruiting_candidate_pages",
  "recruiting_assessments",
  "recruiting_saved_profiles",
  "external_effects",
  "memory_documents",
]);
