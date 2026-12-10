/** One recruiting row change as the account stream names it; candidateKey is set for a saved person. */
export type RecruitingChange = { roleId: string | null; candidateKey?: string | null };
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
