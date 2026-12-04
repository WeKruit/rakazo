type Listener = (roleId: string | null) => void;

const listeners = new Set<Listener>();

/**
 * The account stream forwards each recruiting data change (the recruiting tables announce their
 * own writes), so every open recruiting screen reads again, whoever wrote the rows.
 */
export function publishRecruitingChange(roleId: string | null) {
  for (const listener of listeners) listener(roleId);
}

export function subscribeRecruitingChanges(listener: Listener) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
