import { Trans, useLingui } from "@lingui/react/macro";
import type { RecruitingCrmDataOutput } from "@rakazo/contracts";
import { vendorNeutralServiceName } from "@rakazo/core";
import { Button } from "@rakazo/ui-web";
import { useContext } from "react";
import { useInRouterContext, useSearchParams } from "react-router-dom";
import { useRecruitingDetail } from "./detail";
import { InterviewCalendar } from "./InterviewCalendar";
import { useInterviewOutcomes } from "./InterviewOutcome";
import { InterviewSchedule } from "./InterviewSchedule";
import type { SchedulingPlanHandoff } from "./SchedulingPlan";
import { SchedulingPlanHistory } from "./SchedulingPlan";
import type { RecruitingTabProps } from "./shared";
import {
  ConnectionState,
  CrmGate,
  crmRoleKey,
  formatDate,
  LoadMore,
  OpenConnectionsContext,
  statusText,
  TabHeader,
  TabLoading,
  TabNotice,
  useCrmData,
  useCrmPages,
  useRoleCrm,
  useSavedCorrespondence,
} from "./shared";

type Tracked = Extract<RecruitingCrmDataOutput, { operation: "important" }>["items"][number];
type Row = Extract<RecruitingCrmDataOutput, { operation: "candidates" }>["items"][number] &
  Partial<Pick<Tracked, "statusChangedAt" | "updatedAt">>;

/** Interview negotiation and booking state for the role as stored in the CRM and calendar reads. */
export function InterviewTab({
  candidateId,
  candidateKey,
  eventId,
  candidateEmail,
  threadId,
  onReviewSchedulingPlan,
  onRequest,
  ...props
}: RecruitingTabProps & {
  /** Shows only this candidate's interview state and calendar events (the detail panel). */
  candidateId?: string;
  /** The person's saved search key; matches the interviews the calendar read attributed to them. */
  candidateKey?: string;
  eventId?: string;
  candidateEmail?: string | null;
  threadId?: string;
  onReviewSchedulingPlan?: (handoff: SchedulingPlanHandoff) => void;
  /** Sends the recruiter's move or cancel request for an interview to this role's conversation. */
  onRequest?: (text: string) => void;
}) {
  const { t } = useLingui();
  const openConnections = useContext(OpenConnectionsContext);
  const detail = useRecruitingDetail();
  const routed = useInRouterContext();
  const crm = useRoleCrm(props);
  const ready = crm.status === "ready" ? crm.target : null;
  // The CRM's own Interview stage for this role; CRMs without the stage filter fall back to the
  // organization-wide interview workflow statuses, matched to this role below.
  const staged = useCrmPages(
    crm,
    "candidates",
    ready ? { crmRoleId: ready.crmRoleId, stage: "Interview" } : null,
    props,
  );
  const fallback = staged.failed;
  const page = (status: "needs_scheduling" | "scheduled" | "awaiting_feedback") =>
    ready && fallback ? { status, limit: 50 } : null;
  const reads = [
    {
      status: t`Needs scheduling`,
      read: useCrmData(crm, "important", page("needs_scheduling"), props),
    },
    { status: t`Scheduled`, read: useCrmData(crm, "important", page("scheduled"), props) },
    {
      status: t`Awaiting feedback`,
      read: useCrmData(crm, "important", page("awaiting_feedback"), props),
    },
  ];
  const calendar = useSavedCorrespondence(props, "interview");
  const interviewOutcomes = useInterviewOutcomes(
    props.roleId ? [props.roleId] : [],
    props.refreshSignal,
  );
  const outcomeProps = props.roleId
    ? {
        roleId: props.roleId,
        outcomes: interviewOutcomes.outcomes,
        onRecordOutcome: interviewOutcomes.record,
      }
    : {};
  const roleKey = ready ? crmRoleKey(ready) : null;
  const forRole = (items: readonly Tracked[]) => items.filter((item) => item.roleKey === roleKey);
  const loading = staged.loading || (fallback && reads.some(({ read }) => read.loading));
  const failed = fallback && reads.some(({ read }) => read.failed);
  const loaded = fallback ? reads.every(({ read }) => read.data) : Boolean(staged.data);
  const truncated = fallback && reads.some(({ read }) => read.data?.nextOffset != null);
  const allRows: { status: string; item: Row }[] = fallback
    ? reads.flatMap(({ status, read }) =>
        forRole(read.data?.items ?? []).map((item) => ({ status, item })),
      )
    : (staged.data?.items ?? []).map((item) => ({ status: statusText(item.stage), item }));
  // One person's interviews (the detail panel), named by any of their ids.
  const person = Boolean(candidateId || candidateKey || candidateEmail);
  const rows = person ? allRows.filter(({ item }) => item.candidateId === candidateId) : allRows;
  const email = candidateEmail?.trim().toLowerCase();
  const events = (calendar.data?.status === "ready" ? calendar.data.events : []).filter(
    (event) =>
      !person ||
      (candidateKey !== undefined && event.candidateKey === candidateKey) ||
      Boolean(
        email &&
          event.attendees.some((attendee) => {
            // Calendar attendees are bare addresses or display-name <address> values.
            const address = attendee.trim().match(/^[^<>]*<([^<>]+)>$/)?.[1] ?? attendee;
            return address.trim().toLowerCase() === email;
          }),
      ),
  );
  return (
    <section aria-label={t`Interview`} className="pb-24 lg:pb-0">
      {person ? null : <TabHeader title={<Trans>Interview</Trans>} />}
      {calendar.loading ? <TabLoading /> : null}
      {!props.conversation ? (
        <TabNotice>
          <Trans>Open the role conversation to see saved calendar records.</Trans>
        </TabNotice>
      ) : calendar.failed || calendar.data?.status === "failed" ? (
        <TabNotice alert>
          <Trans>Could not load interviews. Try refreshing.</Trans>
        </TabNotice>
      ) : calendar.data?.status === "unsupported" ? (
        <TabNotice>
          <Trans>No calendar is connected.</Trans>
          {openConnections ? (
            <Button className="ml-2" size="sm" variant="outline" onClick={openConnections}>
              <Trans>Connect calendar</Trans>
            </Button>
          ) : null}
        </TabNotice>
      ) : calendar.data?.status === "not_checked" ? (
        <TabNotice>
          <Trans>
            No interviews yet. When a candidate replies yes, Kruit offers times from your calendar for
            you to approve.
          </Trans>
          {/* Same rule as the all-roles Interview page: no calendar source connected. */}
          {openConnections &&
          !calendar.data.connections.some((connection) => connection.status !== "needs_connection") ? (
            <Button className="ml-2" size="sm" variant="outline" onClick={openConnections}>
              <Trans>Connect calendar</Trans>
            </Button>
          ) : null}
        </TabNotice>
      ) : null}
      {calendar.data?.partial ? (
        <TabNotice>
          <Trans>Some interviews could not be shown.</Trans>
        </TabNotice>
      ) : null}
      {calendar.data?.connectionChanged ? (
        <TabNotice>
          <Trans>The calendar connection changed. These saved records may be out of date.</Trans>
        </TabNotice>
      ) : null}
      {calendar.data?.connections
        .filter((connection) => connection.status !== "configured" || connection.checkIssue)
        .map((connection, index) => (
          <p key={`${index}:${connection.name}`} className="text-sm text-muted-foreground">
            {connection.name} · <ConnectionState connection={connection} />
            {connection.checkIssue?.status === "failed" ? (
              <>
                {" · "}
                <Trans>A saved check failed.</Trans>
              </>
            ) : null}
          </p>
        ))}
      {!calendar.failed &&
      (calendar.data?.status === "ready" || calendar.data?.status === "empty") ? (
        <div className="space-y-3">
          {person && !events.length ? (
            <p className="text-sm text-muted-foreground">
              <Trans>No saved calendar records matched this candidate.</Trans>
            </p>
          ) : null}
          {person || !routed ? (
            <InterviewSchedule events={events} onRequest={onRequest} {...outcomeProps} />
          ) : (
            <RoleInterviewSchedule events={events} onRequest={onRequest} {...outcomeProps} />
          )}
          {/* One person's briefing lists their interviews; the week grid is the role page's. */}
          {person ? null : routed ? (
            <RoleInterviewCalendar
              eventId={eventId}
              events={events}
              onRequest={onRequest}
              contextLabel={ready ? `${ready.roleLabel} · ${ready.clientLabel}` : undefined}
            />
          ) : (
            <InterviewCalendar
              key={eventId}
              initialEventId={eventId}
              events={events}
              onRequest={onRequest}
              contextLabel={ready ? `${ready.roleLabel} · ${ready.clientLabel}` : undefined}
            />
          )}
          {calendar.data.checkedAt ? (
            <p className="text-xs text-muted-foreground">
              <Trans>Calendar last checked</Trans> · {formatDate(calendar.data.checkedAt)}
            </p>
          ) : null}
        </div>
      ) : null}
      {!person && threadId ? (
        <SchedulingPlanHistory
          threadId={threadId}
          roleId={props.roleId}
          refreshSignal={props.refreshSignal}
          onReview={onReviewSchedulingPlan}
        />
      ) : null}
      {!person && !calendar.failed && calendar.data?.operations?.length ? (
        <section aria-label={t`Reply outcomes`} className="mt-6 space-y-2">
          <h3 className="text-sm font-medium">
            <Trans>Reply outcomes</Trans>
          </h3>
          <p className="text-xs text-muted-foreground">
            <Trans>These replies are not linked to a specific calendar event.</Trans>
          </p>
          <ul className="space-y-2">
            {calendar.data.operations.map((operation) => (
              <li key={operation.id} className="text-sm">
                <span>
                  {operation.outcome === "failed" ? (
                    <Trans>Reply failed</Trans>
                  ) : (
                    <Trans>Reply outcome unknown</Trans>
                  )}
                </span>
                <span className="text-muted-foreground">
                  {" "}
                  · {vendorNeutralServiceName(operation.sourceName)} ·{" "}
                  {formatDate(operation.checkedAt)}
                </span>
              </li>
            ))}
          </ul>
        </section>
      ) : null}
      <details aria-label={t`Candidate interview status`} className="mt-6">
        <summary>
          <Trans>Candidate status</Trans>
        </summary>
        <CrmGate crm={crm} />
        {loading ? <TabLoading /> : null}
        {failed ? (
          <TabNotice alert>
            <Trans>Could not load candidate records. Try refreshing.</Trans>
          </TabNotice>
        ) : null}
        {loaded && !rows.length ? (
          <TabNotice>
            <Trans>No interviews in progress for this role.</Trans>
          </TabNotice>
        ) : null}
        {rows.length ? (
          <div className="hire-table-wrap overflow-x-auto">
            <table className="hire-table w-full text-left text-sm">
              <thead>
                <tr>
                  {[t`Candidate`, t`Status`, t`Email`, t`Updated`].map((label) => (
                    <th scope="col" key={label}>
                      {label}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {rows.map(({ status, item }) => (
                  <tr key={item.candidateId}>
                    <th scope="row">
                      {detail && !person ? (
                        <Button
                          variant="link"
                          className="h-auto p-0"
                          onClick={() =>
                            detail.open({
                              view: "interview",
                              person: item,
                              role: {
                                roleId: props.roleId,
                                spaceId: props.spaceId,
                                conversation: props.conversation,
                              },
                            })
                          }
                        >
                          {item.name}
                        </Button>
                      ) : (
                        item.name
                      )}
                      {item.title ? <small className="block">{item.title}</small> : null}
                    </th>
                    <td>{status}</td>
                    <td>{item.email ?? "—"}</td>
                    <td>{formatDate(item.statusChangedAt ?? item.updatedAt)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : null}
        {fallback ? null : <LoadMore pages={staged} />}
        {truncated ? (
          <p className="mt-2 text-xs text-muted-foreground">
            <Trans>Showing the most recent records.</Trans>
          </p>
        ) : null}
      </details>
    </section>
  );
}

/**
 * Opens an interview's candidate in the role's Contacts view at their interview briefing (profile,
 * why they match, interview brief and notes). Contacts restores a saved candidate a link names,
 * even one off its first page.
 */
function useOpenInterviewCandidate() {
  const [, setSearchParams] = useSearchParams();
  return (event: { candidateKey?: string }) =>
    setSearchParams((previous) => {
      const next = new URLSearchParams(previous);
      next.set("view", "contacts");
      next.set("detail", `interview.sourced:${event.candidateKey}`);
      return next;
    });
}

/** The role page's list, whose candidate links open the person's interview briefing. */
function RoleInterviewSchedule(
  props: Omit<Parameters<typeof InterviewSchedule>[0], "onOpenCandidate">,
) {
  return <InterviewSchedule {...props} onOpenCandidate={useOpenInterviewCandidate()} />;
}

/** The role page's calendar, whose selected interview links to its candidate's briefing. */
function RoleInterviewCalendar({
  eventId,
  ...props
}: Omit<Parameters<typeof InterviewCalendar>[0], "initialEventId" | "onOpenCandidate"> & {
  eventId?: string;
}) {
  return (
    <InterviewCalendar
      key={eventId}
      initialEventId={eventId}
      onOpenCandidate={useOpenInterviewCandidate()}
      {...props}
    />
  );
}
