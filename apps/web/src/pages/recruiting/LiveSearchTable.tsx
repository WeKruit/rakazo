import { useLingui } from "@lingui/react/macro";
import type { RecruitingRequestProgress, RecruitingRoleCandidate } from "@rakazo/contracts";
import { useEffect, useMemo, useState } from "react";
import { verifiedRequestCount } from "@rakazo/contracts";
import { Shimmer } from "../../components/ai/primitives";
import { subscribeRecruitingChanges } from "../../lib/recruiting-changes";
import { rpc } from "../../lib/rpc";
import { roleCandidateProfilePath } from "./roleCandidates";
import { useKeyedRead } from "./shared";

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
  refreshSignal,
}: {
  threadId: string;
  groupId: string;
  progress?: RecruitingRequestProgress;
  refreshSignal?: number;
}) {
  const { t } = useLingui();
  const verified = progress ? verifiedRequestCount(progress) : 0;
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
    [refreshSignal, verified, progress?.sourceProgress?.sources],
  );
  const streamed = useStreamedPeople(threadId, groupId);
  const rows = useMemo(() => {
    const listed = read.data?.items ?? [];
    const known = new Set(listed.map((row) => row.key));
    const fresh = [...streamed.values()].filter((row) => !known.has(row.key)).reverse();
    return [...fresh, ...listed.map((row) => streamed.get(row.key) ?? row)];
  }, [read.data, streamed]).filter(
    // People a search returned; a contact saved without a search (the stage test contacts) is not
    // one of them (round AC: the three test contacts showed as "Grading" before the request).
    (row) => row.sourced && row.sourced.discovered !== false && (progress || !row.sourced.tier),
  );
  if (!rows.length) return null;
  return (
    <div className="mt-2 max-h-72 overflow-auto rounded-lg border border-border">
      <table className="w-full text-left text-sm" aria-label={t`People found so far`} data-live-search>
        <thead className="sticky top-0 bg-card text-muted-foreground">
          <tr>
            <th className="px-3 py-1.5 font-medium">{t`Name`}</th>
            <th className="px-3 py-1.5 font-medium">{t`Title`}</th>
            <th className="px-3 py-1.5 font-medium">{t`Location`}</th>
            <th className="px-3 py-1.5 font-medium">{t`Grade`}</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => (
            <tr key={row.key} className="border-t border-border" data-candidate-key={row.key}>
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
          ))}
        </tbody>
      </table>
    </div>
  );
}

/**
 * Each person the backend saves for this role, read on its own as the account stream names them
 * (user 12-10: "每存一个后端我们也应该 stream back"): no wait for the whole list's re-read. The
 * stream names the person; this reads just that row under the viewer's own access.
 */
function useStreamedPeople(threadId: string, groupId: string) {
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
          setPeople((current) => {
            const next = new Map(current);
            for (const row of page.items) next.set(row.key, row);
            return next;
          });
        })
        .catch(() => undefined);
    };
    const unsubscribe = subscribeRecruitingChanges(({ candidateKey }) => {
      if (!candidateKey) return;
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
