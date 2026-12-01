// Chat link observations for the recruiting reviewer. The reviewer determines delivery from the role, request and provider records.

const PROFILE = /linkedin\.com\/in\/([^\s)\]/?#]+)/giu;

/** The LinkedIn profiles a message links, by lowercased, decoded handle. */
export function profilesIn(text) {
  const found = new Set();
  for (const match of String(text ?? "").matchAll(PROFILE)) {
    let handle = match[1];
    try {
      handle = decodeURIComponent(handle);
    } catch {}
    found.add(handle.toLowerCase());
  }
  return found;
}

/** Each move's visible new profile links and their last appearance before the next move. */
export function requestCompletion(turns, chats) {
  const bot = (chats ?? [])
    .flatMap((chat) => chat.messages ?? [])
    .filter((message) => message.role === "bot" && message.at)
    .map((message) => ({ at: Date.parse(message.at), profiles: profilesIn(message.text) }))
    .sort((a, b) => a.at - b.at);
  const seen = new Set();
  let next = 0;
  const rows = [];
  (turns ?? []).forEach((turn, index) => {
    const start = Date.parse(turn.at);
    const end = index + 1 < turns.length ? Date.parse(turns[index + 1].at) : Infinity;
    for (; next < bot.length && bot[next].at < start; next++)
      for (const profile of bot[next].profiles) seen.add(profile);
    let shown = 0;
    let lastAt = null;
    for (; next < bot.length && bot[next].at < end; next++) {
      const fresh = [...bot[next].profiles].filter((profile) => !seen.has(profile));
      for (const profile of bot[next].profiles) seen.add(profile);
      if (fresh.length) {
        shown += fresh.length;
        lastAt = bot[next].at;
      }
    }
    const asked = Number(turn.move?.people) || 0;
    if (asked > 0)
      rows.push({
        turn: turn.turn,
        asked,
        shown,
        seconds: lastAt === null ? null : Math.round((lastAt - start) / 1000),
      });
  });
  return rows;
}

export const requestOutcomes = ["delivered", "stated", "not delivered", "superseded", "unobserved"];
/** Counts and list times over request rows (each with an outcome). */
export function completionSummary(rows) {
  const count = (outcome) => rows.filter((row) => row.outcome === outcome).length;
  const seconds = rows
    .map((row) => row.seconds)
    .filter((value) => value !== null)
    .sort((a, b) => a - b);
  const at = (share) => (seconds.length ? seconds[Math.floor(share * (seconds.length - 1))] : null);
  return {
    requests: rows.length,
    delivered: count("delivered"),
    stated: count("stated"),
    notDelivered: count("not delivered"),
    superseded: count("superseded"),
    unobserved: count("unobserved"),
    p50: at(0.5),
    p90: at(0.9),
  };
}

/**
 * How much the play's searches overlapped, from the role chats' Results after the play: finds,
 * finds of a person the role already held, and extra rows for one LinkedIn profile.
 */
export function overlapOf(records) {
  const roles = (records ?? []).filter((record) => record.finds !== undefined);
  if (!roles.length) return {};
  const sum = (key) => roles.reduce((total, record) => total + (record[key] ?? 0), 0);
  return { finds: sum("finds"), foundAgain: sum("foundAgain"), sameLinkedIn: sum("sameLinkedIn") };
}

/** Overlap and stuck runs over a version's plays. */
export function overlapSummary(rows) {
  const sum = (key) => rows.reduce((total, row) => total + (row[key] ?? 0), 0);
  return {
    plays: rows.length,
    finds: sum("finds"),
    foundAgain: sum("foundAgain"),
    sameLinkedIn: sum("sameLinkedIn"),
    leftRunning: rows.filter((row) => row.leftRunning?.length).length,
  };
}
