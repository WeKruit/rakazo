import { useLingui } from "@lingui/react/macro";
import type { RecruitingRequestProgress, RecruitingRoleCandidate } from "@rakazo/contracts";
import type { RefObject } from "react";
import { useEffect, useMemo, useRef, useState } from "react";
import { Shimmer } from "../../shared/components/ai/primitives";
import type { RecruitingChangedPerson } from "../../shared/recruiting-changes";
import { subscribeRecruitingChanges } from "../../shared/recruiting-changes";
import { rpc } from "../../shared/rpc";
import { roleCandidateProfilePath } from "./roleCandidates";
import { useArrivals, useKeyedRead } from "./shared";

/** The most recent people a running search brought in, as many as one Results page holds. */
const ROWS = 50;
/** Saves named within this window are read together (a person's row and its occurrence arrive as two). */
const STREAM_BATCH_MS = 150;

/**
 * While a role's search runs, the people it has brought into Results so far, newest first, with
 * their profile fields at once and the grade as soon as it is given (recruiter's spec 2026-12-08:
 * the chat shows a live table; the list message follows when a batch returns). It reads the same
 * Results rows the role's Results page shows. Before the role has saved its request, the people the
 * opening search found from the recruiter's words show here as they wait for their grade (round Y
 * 12-10: they were saved 13–16 s after the message but the table waited ~40 s for the deep search).
 */
export function LiveSearchTable({
  threadId,
  groupId,
  progress,
  roleId,
  refreshSignal,
}: {
  threadId: string;
  groupId: string;
  /** The conversation's role as the roster names it, so streamed people show before any read. */
  roleId?: string;
  progress?: RecruitingRequestProgress;
  refreshSignal?: number;
}) {
  const { t } = useLingui();
  const read = useKeyedRead(
    `live-search:${threadId}`,
    // The open conversation's own read: it goes ahead of queued background reads (round AB 12-10:
    // it waited ~3 s for a browser read slot behind 4–9 s CRM reads after the people were saved).
    () =>
      rpc.recruiting.roleCandidates(
        { groupId, threadId, sort: "recent", limit: ROWS },
        { context: { readPriority: "page" } },
      ),
    {},
    // Saved people and their grades reach the table on the stream; the list is re-read only on the
    // conversation's refresh (round AP 12-10: re-reading on every count or source change ran
    // roleCandidates every 1-3 s per open role chat while it streamed).
    refreshSignal,
  );
  // Round AF 12-10: at six plays the table's first read waited ~15 s for a browser read slot, and
  // until it returned the role was unknown, so every streamed person waited with it.
  const roleIdRef = useRef<string | undefined>(roleId);
  if (roleId) roleIdRef.current = roleId;
  else if (read.data?.roleId) roleIdRef.current = read.data.roleId;
  const streamed = useStreamedPeople(threadId, groupId, roleIdRef);
  const rows = useMemo(() => {
    const listed = read.data?.items ?? [];
    const known = new Set(listed.map((row) => row.key));
    const fresh = [...streamed.values()]
      .filter((row) => !known.has(row.key))
      .reverse()
      .map((row) => ({ ...row, fromStream: true }));
    return lastWhenNotCounted([...fresh, ...listed.map((row) => newerRow(row, streamed.get(row.key)))]);
  }, [read.data, streamed]).filter(
    // People a search returned; a contact saved without a search (the stage test contacts) is not
    // one of them (round AC: the three test contacts showed as "Grading" before the request).
    (row) => row.sourced && row.sourced.discovered !== false && (progress || !row.sourced.tier),
  );
  // Each person who arrives after the table first showed slides in, 60 ms after the one before.
  const arrival = useArrivals(rows.map((row) => row.key));
  if (!rows.length) return null;
  return (
    <div className="mt-2 max-h-72 overflow-auto rounded-lg border border-border">
      <table
        className="w-full text-left text-sm"
        aria-label={t`People found so far`}
        data-live-search
      >
        <thead className="sticky top-0 bg-card text-muted-foreground">
          <tr>
            <th className="px-3 py-1.5 font-medium">{t`Name`}</th>
            <th className="px-3 py-1.5 font-medium">{t`Title`}</th>
            <th className="px-3 py-1.5 font-medium">{t`Location`}</th>
            <th className="px-3 py-1.5 font-medium">{t`Grade`}</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => {
            const enter = arrival(row.key);
            return (
              <tr
                key={row.key}
                className={`border-t border-border ${enter.className ?? ""}`}
                style={enter.style}
                data-candidate-key={row.key}
                // Shown from the stream before the table's own read had the person.
                data-streamed={"fromStream" in row ? "" : undefined}
              >
                <td className="px-3 py-1.5" dir="auto">
                  <a className="underline" href={roleCandidateProfilePath(groupId, row.key)}>
                    {row.name ?? t`Unnamed candidate`}
                  </a>
                </td>
                <td className="px-3 py-1.5 text-muted-foreground" dir="auto">
                  {row.title ?? ""}
                </td>
                <td className="px-3 py-1.5 text-muted-foreground" dir="auto">
                  {row.location ?? ""}
                </td>
                <td className="px-3 py-1.5">
                  {row.sourced?.tier ?? <Shimmer>{t`Grading`}</Shimmer>}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

/**
 * P16: people graded without meeting the role's current hard requirements are listed last; the
 * rest keep their arrival order (PM prod 12-15: the newest Uncertain people of each quick search
 * filled the top of the table above the people who count). The order within each part is kept.
 */
function lastWhenNotCounted<T extends { sourced?: { tier?: string | null; qualification?: { state: string } } | null }>(
  rows: T[],
): T[] {
  const notCounted = (row: T) =>
    Boolean(row.sourced?.tier && row.sourced.qualification && row.sourced.qualification.state !== "verified");
  return [...rows.filter((row) => !notCounted(row)), ...rows.filter(notCounted)];
}

/**
 * Each person the backend saves for this role, read on its own as the account stream names them
 * (user 12-10: "每存一个后端我们也应该 stream back"): no wait for the whole list's re-read. The
 * stream names the person; this reads just that row under the viewer's own access.
 */
function useStreamedPeople(
  threadId: string,
  groupId: string,
  roleIdRef: RefObject<string | undefined>,
) {
  const [people, setPeople] = useState<ReadonlyMap<string, RecruitingRoleCandidate>>(new Map());
  useEffect(() => {
    setPeople(new Map());
    let pending = new Set<string>();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let live = true;
    const flush = () => {
      timer = undefined;
      const candidateKeys = [...pending].slice(0, ROWS);
      pending = new Set();
      void rpc.recruiting
        .roleCandidates(
          { groupId, threadId, sort: "recent", limit: candidateKeys.length, candidateKeys },
          { context: { readPriority: "page" } },
        )
        .then((page) => {
          if (!live || !page.items.length) return;
          if (page.roleId) roleIdRef.current = page.roleId;
          setPeople((current) => {
            const next = new Map(current);
            for (const row of page.items) next.set(row.key, row);
            return next;
          });
        })
        .catch(() => undefined);
    };
    const unsubscribe = subscribeRecruitingChanges(({ roleId, candidateKey, person }) => {
      if (!candidateKey) return;
      if (roleId && roleIdRef.current && roleId !== roleIdRef.current) return;
      // The stream carries the saved row's own display fields: show the person at once, before any
      // read (round AD: a one-person read took 3.5-5.8 s under load). A frame for another role is
      // shown only once this role's read returns the person.
      if (person && roleId && roleId === roleIdRef.current) {
        setPeople((current) => withStreamedFields(current, candidateKey, person));
        // Named by the stream: the table's own refresh adds the rest. Round AE: a read per saved
        // row from every open table (about one a second each) slowed the reads at six plays.
        if (person.name) return;
      }
      pending.add(candidateKey);
      timer ??= setTimeout(flush, STREAM_BATCH_MS);
    });
    return () => {
      live = false;
      if (timer) clearTimeout(timer);
      unsubscribe();
    };
  }, [threadId, groupId]);
  return people;
}

/** The person as the stream's row shows them, under any fields a read already gave. */
function withStreamedFields(
  current: ReadonlyMap<string, RecruitingRoleCandidate>,
  candidateKey: string,
  person: RecruitingChangedPerson,
) {
  const key = `sourced:${candidateKey}`;
  const known = current.get(key);
  // A frame without a name only adds to a person already shown here (a grade for a listed row).
  if (!known && !person.name) return current;
  const pick = (read: string | null | undefined, streamed: string | null | undefined) =>
    read ?? streamed ?? null;
  const sourced = known?.sourced ?? {
    candidateKey,
    discovered: true,
    score: null,
    rank: null,
    tier: null,
    matchSummary: null,
    criteria: [],
  };
  const next = new Map(current);
  next.set(key, {
    ...(known ?? { email: null, crm: null, shortlisted: false, shortlistedAt: null }),
    key,
    name: pick(known?.name, person.name),
    title: pick(known?.title, person.title),
    location: pick(known?.location, person.location),
    linkedinUrl: pick(known?.linkedinUrl, person.linkedinUrl),
    sourced: { ...sourced, tier: sourced.tier ?? person.grade ?? null },
  } as RecruitingRoleCandidate);
  return next;
}

/** The listed row, with what a later streamed save of the same person adds to it. */
function newerRow(listed: RecruitingRoleCandidate, streamed: RecruitingRoleCandidate | undefined) {
  if (!streamed) return listed;
  const tier = streamed.sourced?.tier ?? listed.sourced?.tier ?? null;
  return {
    ...listed,
    ...streamed,
    sourced: streamed.sourced ? { ...streamed.sourced, tier } : listed.sourced,
  };
}
