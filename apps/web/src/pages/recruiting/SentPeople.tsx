import { useLingui } from "@lingui/react/macro";
import type { SentPerson } from "@rakazo/contracts";
import { Button, Empty, EmptyHeader, EmptyMedia, EmptyTitle } from "@rakazo/ui-web";
import { Clock, ThumbsUp } from "lucide-react";
import { useState } from "react";
import { rpc } from "../../lib/rpc";
import { useKeyedRead } from "./shared";

const PAGE = 50;

/**
 * The people this account emails, one row per person and role: what last went out, what goes out
 * next and how it went. Reads the stored observation, never the mail service.
 */
export function SentPeople({
  spaceId,
  roleId,
  status,
  interested,
  refreshSignal,
}: {
  spaceId: string | undefined;
  roleId?: string;
  /** Only the people whose email has not gone out yet: the Emails page's Scheduled list. */
  status?: "waiting";
  /** Only the people the mail service marks interested: the Emails page's Interested list. */
  interested?: boolean;
  refreshSignal?: unknown;
}) {
  const { t, i18n } = useLingui();
  const [pages, setPages] = useState(1);
  const read = useKeyedRead(
    spaceId
      ? JSON.stringify([
          "sent-people",
          spaceId,
          roleId ?? null,
          status ?? null,
          interested ?? false,
          pages,
        ])
      : null,
    (signal?: AbortSignal) =>
      rpc.recruiting.sentPeople(
        {
          ...(roleId ? { roleId } : {}),
          ...(status ? { status } : {}),
          ...(interested ? { interested } : {}),
          offset: 0,
          limit: PAGE * pages,
        },
        { ...(signal ? { signal } : {}), context: { spaceId: spaceId! } },
      ),
    {},
    refreshSignal,
  );
  const statusLabel: Record<SentPerson["status"], string> = {
    waiting: t`Waiting to send`,
    sent: t`Sent`,
    replied: t`Replied`,
    paused: t`Paused`,
    stopped: t`Stopped`,
    bounced: t`Bounced`,
    unsubscribed: t`Unsubscribed`,
  };
  const when = (value: string | null) =>
    value
      ? new Date(value).toLocaleString(i18n.locale, {
          month: "short",
          day: "numeric",
          hour: "numeric",
          minute: "2-digit",
        })
      : "—";
  const people = read.data?.items ?? [];
  if (!read.data) return null;
  // The Emails page's own tabs: the tab names the list, so no heading or totals.
  const tab = Boolean(status || interested);
  if (tab && !people.length)
    return (
      <Empty className="py-16">
        <EmptyHeader>
          <EmptyMedia variant="icon">
            {interested ? <ThumbsUp aria-hidden /> : <Clock aria-hidden />}
          </EmptyMedia>
          <EmptyTitle>
            {interested ? t`No one marked interested yet` : t`Nothing scheduled to send`}
          </EmptyTitle>
        </EmptyHeader>
      </Empty>
    );
  return (
    <section className={tab ? "min-w-0 p-5" : "mt-7 min-w-0"} aria-label={t`People emailed`}>
      {tab ? null : <h2 className="mb-3 text-base font-semibold">{t`People emailed`}</h2>}
      {/* The role tab keeps its own batch overview above; the account page has only these. */}
      {people.length && !roleId && !tab ? (
        <dl className="mb-4 grid grid-cols-3 gap-2">
          {(
            [
              [t`Emailed`, read.data.counts.emailed],
              [t`Waiting to send`, read.data.counts.waiting],
              [t`Replied`, read.data.counts.replied],
            ] as const
          ).map(([label, value]) => (
            <div key={label} className="min-w-0 rounded-lg border bg-muted/20 p-3">
              <dt className="truncate text-xs text-muted-foreground">{label}</dt>
              <dd className="mt-1 text-xl font-semibold tabular-nums">
                {value.toLocaleString(i18n.locale)}
              </dd>
            </div>
          ))}
        </dl>
      ) : null}
      {people.length ? (
        <div className="overflow-x-auto rounded-lg border">
          <table className="w-full text-sm">
            <thead className="text-left text-muted-foreground">
              <tr>
                <th className="px-3 py-2 font-medium">{t`Person`}</th>
                {roleId ? null : <th className="px-3 py-2 font-medium">{t`Role`}</th>}
                <th className="px-3 py-2 font-medium">{t`Last email`}</th>
                <th className="px-3 py-2 font-medium">{t`Next email`}</th>
                <th className="px-3 py-2 font-medium">{t`Status`}</th>
              </tr>
            </thead>
            <tbody>
              {people.map((person) => (
                <tr
                  key={`${person.email}:${person.roleId ?? ""}`}
                  className="border-t"
                  title={t`Updated ${when(person.observedAt)}`}
                >
                  <td className="max-w-64 px-3 py-2">
                    <div className="truncate">{person.name ?? person.email}</div>
                    {person.name ? (
                      <div className="truncate text-xs text-muted-foreground">{person.email}</div>
                    ) : null}
                  </td>
                  {roleId ? null : (
                    <td className="max-w-48 truncate px-3 py-2">{person.roleTitle ?? "—"}</td>
                  )}
                  <td className="px-3 py-2 tabular-nums">{when(person.lastSentAt)}</td>
                  <td className="px-3 py-2 tabular-nums">
                    {person.status !== "waiting"
                      ? "—"
                      : person.nextAt
                        ? when(person.nextAt)
                        : t`Going out now`}
                  </td>
                  <td className="px-3 py-2">{statusLabel[person.status]}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <p className="text-sm text-muted-foreground">{t`No one emailed yet.`}</p>
      )}
      {read.data.nextOffset !== null ? (
        <Button className="mt-3" variant="outline" size="sm" onClick={() => setPages(pages + 1)}>
          {t`Show more`}
        </Button>
      ) : null}
    </section>
  );
}
