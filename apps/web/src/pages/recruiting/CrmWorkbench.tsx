import { lazyPanel } from "../../components/ErrorBoundary";
import { withFeatureMessages } from "../../lib/i18n";
import type { RecruitingInboxEmail, RecruitingTabProps } from "../recruiting";

const CrmHistory = lazyPanel(() =>
  withFeatureMessages(() => import("./CrmHistory")).then((m) => m.CrmHistory),
);
const SequenceTab = lazyPanel(() =>
  withFeatureMessages(() => import("./SequenceTab")).then((m) => m.SequenceTab),
);
const InterviewTab = lazyPanel(() =>
  withFeatureMessages(() => import("./InterviewTab")).then((m) => m.InterviewTab),
);
const InboxWithReply = lazyPanel(() => import("./InboxTab").then((m) => m.InboxWithReply));

import { Trans, useLingui } from "@lingui/react/macro";
import { ORPCError } from "@orpc/client";
import type {
  RecruitingCrmDataInput,
  RecruitingCrmDataOutput,
  RecruitingCrmTarget,
} from "@rakazo/contracts";
import { recruitingCriterionText } from "@rakazo/contracts";
import { Button } from "@rakazo/ui-web";
import type { ReactNode } from "react";
import { useCallback, useEffect, useId, useRef, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { clearRecruitingReads, fetchRecruitingRead } from "../../lib/recruiting-read-cache";
import { rpc } from "../../lib/rpc";
import type { RecruitingDetailPerson } from "../recruiting/detail";
import { useRecruitingDetail } from "../recruiting/detail";
import { TabLoading, tabCacheSlot, useKeyedRead } from "../recruiting/shared";
import type { Props, RecruitingWorkspaceRead } from "../recruiting/workspace-types";
import type { RecruitingWorkspaceView } from "../shell/RecruitingNavigation";
import { MustHavesLine, RoleDetailsMenu } from "./RoleDetailsMenu";

type BoundRole = {
  roleId: string;
  spaceId: string;
  title: string;
  crmTarget: RecruitingCrmTarget;
};

/**
 * The role conversation's native role when it is bound to a CRM role; `done` once known. The
 * binding is handed to the role tabs so they read CRM rows without re-reading it.
 */
function useBoundRole(
  threadId: string,
  enabled: boolean,
  refreshSignal: number,
  cache: Pick<Props, "readCache" | "readCacheScope">,
  workspaceRead?: RecruitingWorkspaceRead,
): {
  done: boolean;
  /** The binding has answered for the latest refresh, so an earlier answer cannot be acted on. */
  current: boolean;
  role?: BoundRole;
  title?: string;
  nativeRoleId?: string;
  /** The role's current hard requirements, from the same revision the search and count read. */
  mustHaves?: string[];
} {
  const read = useKeyedRead(
    enabled && !workspaceRead ? threadId : null,
    async (): Promise<{
      role?: BoundRole;
      title?: string;
      nativeRoleId?: string;
      mustHaves?: string[];
      answers: number;
    }> => {
      const workspace = await fetchRecruitingRead(
        cache.readCache,
        cache.readCacheScope,
        "getWorkspace",
        { threadId },
        () => rpc.recruiting.getWorkspace({ threadId }),
      );
      // The native role names the workbench, bound to a CRM role or not.
      const title = workspace?.role.title;
      const mustHaves = workspace ? hardRequirements(workspace) : undefined;
      return workspace?.crmTarget
        ? {
            title,
            mustHaves,
            nativeRoleId: workspace.role.id,
            role: {
              roleId: workspace.role.id,
              spaceId: workspace.role.spaceId,
              title: workspace.role.title,
              crmTarget: workspace.crmTarget.target,
            },
            answers: refreshSignal,
          }
        : { title, mustHaves, nativeRoleId: workspace?.role.id, answers: refreshSignal };
    },
    tabCacheSlot(cache, ["boundRole", threadId]),
    refreshSignal,
  );
  if (workspaceRead) {
    const workspace = workspaceRead.workspace;
    return {
      done: !enabled || workspace !== undefined,
      current: true,
      title: workspace?.role.title,
      mustHaves: workspace ? hardRequirements(workspace) : undefined,
      nativeRoleId: workspace?.role.id,
      role: workspace?.crmTarget
        ? {
            roleId: workspace.role.id,
            spaceId: workspace.role.spaceId,
            title: workspace.role.title,
            crmTarget: workspace.crmTarget.target,
          }
        : undefined,
    };
  }
  return {
    done: !enabled || Boolean(read.data) || read.failed,
    current: !enabled || read.failed || read.data?.answers === refreshSignal,
    role: read.data?.role,
    title: read.data?.title,
    mustHaves: read.data?.mustHaves,
    nativeRoleId: read.data?.nativeRoleId,
  };
}

function hardRequirements(
  workspace: NonNullable<Awaited<ReturnType<typeof rpc.recruiting.getWorkspace>>>,
) {
  return workspace.revision.criteria
    .filter((criterion) => criterion.priority === "hard")
    .map((criterion) => recruitingCriterionText(criterion.expression));
}


const denied = (error: unknown) =>
  error instanceof ORPCError && ["UNAUTHORIZED", "FORBIDDEN", "NOT_FOUND"].includes(error.code);

/**
 * One stored CRM view read on the shared keyed read: the input names the data, the refresh
 * revalidates it, and an answer outside the pinned scope is a failure, never shown.
 */
function useStoredCrmRead<T extends RecruitingCrmDataOutput>(
  input: Parameters<typeof rpc.recruiting.crmData>[0] | undefined,
  enabled: boolean,
  { readCache, readCacheScope }: Pick<Props, "readCache" | "readCacheScope">,
  refresh: number,
  accepts: (value: RecruitingCrmDataOutput) => value is T,
) {
  const identity = input ? JSON.stringify(input) : null;
  const read = useKeyedRead(
    identity && JSON.stringify([readCacheScope ?? null, identity]),
    () => rpc.recruiting.crmData(input!),
    readCacheScope && identity
      ? { cache: readCache, key: `${readCacheScope}:crm:${identity}` }
      : {},
    refresh,
    enabled,
  );
  const error = read.failed ? read.error : undefined;
  useEffect(() => {
    if (denied(error)) clearRecruitingReads(readCache, readCacheScope);
  }, [error, readCache, readCacheScope]);
  if (!identity) return undefined;
  const data = read.data && accepts(read.data) ? read.data : undefined;
  return {
    data,
    loading: read.loading || read.saved,
    failed: read.failed || (read.data !== undefined && !data),
    /** Answered by the server on this page, not only the saved copy. */
    validated: data !== undefined && !read.saved,
  };
}

export function useCrmWorkbenchModel({
  workspaceRead,
  onReviewSchedulingPlan,
  browse,
  agent,
  threadId,
  botId,
  groupId,
  readCache,
  readCacheScope,
  showDiagnostics = false,
  refreshSignal = 0,
}: Props & { browse: NonNullable<Props["crmBrowse"]>; agent?: ReactNode }) {
  const { t } = useLingui();
  const [queryDraft, setQueryDraft] = useState("");
  const [query, setQuery] = useState("");
  const [offset, setOffset] = useState(0);
  const [refresh, setRefresh] = useState(0);
  const bound = useBoundRole(
    threadId,
    Boolean(agent),
    refreshSignal + refresh,
    {
      readCache,
      readCacheScope,
    },
    workspaceRead?.threadId === threadId && workspaceRead.refreshSignal === refreshSignal + refresh
      ? workspaceRead
      : undefined,
  );
  const boundRole = bound.role && {
    roleId: bound.role.roleId,
    spaceId: bound.role.spaceId,
    crmTarget: bound.role.crmTarget,
    readCache,
    readCacheScope,
  };
  // The role tabs read their own CRM data; stored CRM views read only when they are shown, and
  // only once the binding has answered for the latest refresh.
  const storedCrmReads = !agent || (bound.done && bound.current && !bound.role);
  const [mailPageSelection, setMailPageSelection] = useState<{
    candidateId: string;
    cursor: Extract<RecruitingCrmDataInput, { operation: "mail" }>["cursor"];
  }>();
  const mailCursor =
    mailPageSelection?.candidateId === browse.candidateId ? mailPageSelection?.cursor : undefined;
  const setMailCursor = (
    cursor: Extract<RecruitingCrmDataInput, { operation: "mail" }>["cursor"],
  ) =>
    setMailPageSelection(
      browse.candidateId ? { candidateId: browse.candidateId, cursor } : undefined,
    );
  const [selectedMail, setSelectedMail] = useState<string>();
  type CandidatePage = Extract<RecruitingCrmDataOutput, { operation: "candidates" }>;
  type MailPage = Extract<RecruitingCrmDataOutput, { operation: "mail" }>;
  const target = groupId ? { groupId } : { botId: botId! };
  const input = {
    ...target,
    operation: "candidates" as const,
    ...browse.selection,
    query,
    limit: 30,
    offset,
  };
  const key = JSON.stringify([readCacheScope, input]);
  const liveRefresh = refreshSignal + refresh;
  const cacheProps = { readCache, readCacheScope };
  const candidates = useStoredCrmRead(
    input,
    storedCrmReads,
    cacheProps,
    liveRefresh,
    (value): value is CandidatePage =>
      value.operation === "candidates" &&
      value.source.serverId === browse.selection.serverId &&
      value.source.serverRevision === browse.selection.serverRevision &&
      value.source.organizationId === browse.selection.organizationId &&
      (!browse.selection.crmRoleId || value.selectedRole?.crmRoleId === browse.selection.crmRoleId),
  );
  const read = candidates && { key, ...candidates };
  const page = read?.data;
  const mailInput = {
    ...target,
    operation: "mail" as const,
    serverId: browse.selection.serverId,
    serverRevision: browse.selection.serverRevision,
    organizationId: browse.selection.organizationId,
    candidateId: browse.candidateId ?? "",
    ...(browse.selection.crmRoleId ? { crmRoleId: browse.selection.crmRoleId } : {}),
    limit: 30,
    ...(mailCursor ? { cursor: mailCursor } : {}),
  };
  useEffect(() => {
    setSelectedMail(undefined);
  }, [browse.candidateId]);
  const currentMail = useStoredCrmRead(
    browse.view === "inbox" && browse.candidateId && storedCrmReads ? mailInput : undefined,
    true,
    cacheProps,
    liveRefresh,
    (value): value is MailPage =>
      value.operation === "mail" &&
      value.source.serverId === browse.selection.serverId &&
      value.source.serverRevision === browse.selection.serverRevision &&
      value.source.organizationId === browse.selection.organizationId &&
      value.candidateId === browse.candidateId &&
      value.nativeCorrespondence.every(
        (entry) =>
          entry.candidateId === browse.candidateId &&
          entry.crmRoleId === browse.selection.crmRoleId,
      ),
  );
  const mailPage = currentMail?.data;
  const nativeMail = mailPage?.nativeCorrespondence ?? [];
  const nativeByEmail = new Map<string, (typeof nativeMail)[number]>();
  for (const entry of nativeMail) {
    if (!entry.email) continue;
    const previous = nativeByEmail.get(entry.email.id);
    if (!previous || Date.parse(entry.checkedAt) > Date.parse(previous.checkedAt))
      nativeByEmail.set(entry.email.id, entry);
  }
  const nativeEmails = [...nativeByEmail.values()];
  const inboxEmails = [
    ...nativeEmails.flatMap((entry) =>
      entry.email ? [{ ...entry.email, id: `native:${entry.email.id}` }] : [],
    ),
    ...(mailPage?.items.map((item) => ({
      id: `crm:${item.id}`,
      sender: item.sender,
      recipients: item.recipients,
      subject: item.subject ?? "",
      body: item.body ?? "",
      snippet: item.partial,
      date: item.date,
      url: null,
    })) ?? []),
  ];
  const selectedInboxEmail = inboxEmails.find((item) => item.id === selectedMail) ?? inboxEmails[0];
  const selectedNativeMail = nativeEmails.find(
    (entry) => entry.email && `native:${entry.email.id}` === selectedInboxEmail?.id,
  );
  const nativeMailStatus = {
    read: t`Saved email`,
    sent_recorded: t`Send recorded`,
    scheduled: t`Scheduled`,
    unknown: t`Send outcome unknown`,
  };
  const draftEmail = currentMail?.validated ? selectedInboxEmail : undefined;
  const people = page?.items ?? [];
  const selectedPerson = people.find((person) => person.candidateId === browse.candidateId);
  const importantView = ["interview", "workflow"].includes(browse.view);
  type ImportantStatus = NonNullable<
    Extract<RecruitingCrmDataInput, { operation: "important" }>["status"]
  >;
  const workflowLabels = {
    waiting_resume: t`Waiting for resume`,
    resume_ready: t`Resume ready`,
    introduced: t`Introduced`,
    needs_scheduling: t`Needs scheduling`,
    scheduled: t`Scheduled`,
    awaiting_feedback: t`Awaiting feedback`,
  };
  const [statusSelection, setStatusSelection] = useState<{
    view: RecruitingWorkspaceView;
    status: ImportantStatus | "";
  }>();
  const importantStatus =
    statusSelection?.view === browse.view
      ? statusSelection.status
      : browse.view === "interview"
        ? "needs_scheduling"
        : "";
  const [sectionPage, setSectionPage] = useState<{ key: string; offset: number }>();
  const sectionScope = JSON.stringify([browse.view, importantStatus]);
  const sectionOffset = sectionPage?.key === sectionScope ? sectionPage.offset : 0;
  const pinned = {
    serverId: browse.selection.serverId,
    serverRevision: browse.selection.serverRevision,
    organizationId: browse.selection.organizationId,
  };
  const sectionInput = importantView
    ? {
        ...target,
        ...pinned,
        operation: "important" as const,
        ...(importantStatus ? { status: importantStatus } : {}),
        limit: 30,
        offset: sectionOffset,
      }
    : browse.view === "sequence" && browse.selection.crmRoleId
      ? {
          ...target,
          ...pinned,
          operation: "roleCampaigns" as const,
          crmRoleId: browse.selection.crmRoleId,
          limit: 30,
          offset: sectionOffset,
        }
      : undefined;
  type SectionPage = Extract<RecruitingCrmDataOutput, { operation: "important" | "roleCampaigns" }>;
  const section = useStoredCrmRead(
    sectionInput,
    storedCrmReads,
    cacheProps,
    liveRefresh,
    (value): value is SectionPage =>
      (value.operation === "important" || value.operation === "roleCampaigns") &&
      value.operation === sectionInput?.operation &&
      value.source.serverId === pinned.serverId &&
      value.source.serverRevision === pinned.serverRevision &&
      value.source.organizationId === pinned.organizationId &&
      (value.operation !== "roleCampaigns" || value.crmRoleId === browse.selection.crmRoleId),
  );
  const important = section?.data?.operation === "important" ? section.data : undefined;
  const campaigns = section?.data?.operation === "roleCampaigns" ? section.data : undefined;
  const [detailsPage, setDetailsPage] = useState<{ candidateId: string; offset: number }>();
  const detailsOffset =
    detailsPage?.candidateId === browse.candidateId ? (detailsPage?.offset ?? 0) : 0;
  const detailsInput =
    browse.candidateId && ["feedback", "sequence"].includes(browse.view)
      ? {
          ...target,
          ...pinned,
          operation: "candidateDetails" as const,
          candidateId: browse.candidateId,
          limit: 30,
          offset: detailsOffset,
        }
      : undefined;
  type DetailsPage = Extract<RecruitingCrmDataOutput, { operation: "candidateDetails" }>;
  const currentDetails = useStoredCrmRead(
    detailsInput,
    storedCrmReads,
    cacheProps,
    liveRefresh,
    (value): value is DetailsPage =>
      value.operation === "candidateDetails" &&
      value.source.serverId === pinned.serverId &&
      value.source.serverRevision === pinned.serverRevision &&
      value.source.organizationId === pinned.organizationId &&
      value.candidateId === browse.candidateId,
  );
  const details = currentDetails?.data;
  const contactRegion = useRef<HTMLElement>(null);
  const contactHeadingId = useId();
  const revealedContact = useRef<string | null>(null);
  const contactRead = browse.view === "inbox" ? currentMail : currentDetails;
  const outbox = contactRead?.data?.outbox;
  const contactReady = Boolean(contactRead?.data || contactRead?.failed);
  const contactKey = JSON.stringify([
    readCacheScope,
    browse.view,
    browse.view === "inbox" ? mailInput : detailsInput,
    browse.view === "inbox" ? selectedMail : undefined,
  ]);
  const revealContact = useCallback(() => {
    contactRegion.current?.scrollIntoView({ block: "start" });
    contactRegion.current?.focus({ preventScroll: true });
  }, []);
  useEffect(() => {
    if (!browse.candidateId || !["inbox", "feedback", "sequence"].includes(browse.view)) {
      revealedContact.current = null;
      return;
    }
    if (!contactReady || revealedContact.current === contactKey) return;
    const frame = window.requestAnimationFrame(() => {
      if (!contactRegion.current) return;
      revealContact();
      revealedContact.current = contactKey;
    });
    return () => window.cancelAnimationFrame(frame);
  }, [browse.candidateId, browse.view, contactKey, contactReady, revealContact]);
  // A cold history chunk may mount after the initial reveal effect has run.
  const onHistoryMounted = useCallback(() => {
    if (!browse.candidateId || !["inbox", "feedback", "sequence"].includes(browse.view)) return;
    if (!contactReady || revealedContact.current === contactKey || !contactRegion.current) return;
    revealContact();
    revealedContact.current = contactKey;
  }, [browse.candidateId, browse.view, contactKey, contactReady, revealContact]);
  const detail = useRecruitingDetail();
  function selectContact(
    id: string,
    view?: RecruitingWorkspaceView,
    person?: RecruitingDetailPerson,
  ) {
    // A role with its own workbench opens the person beside the page instead of switching tabs.
    if (detail && boundRole && person && (!view || view === "inbox")) {
      detail.open({ view: "thread", person, role: { ...boundRole, conversation: target } });
      return;
    }
    if (browse.view === (view ?? "inbox") && browse.candidateId === id && contactReady)
      revealContact();
    if (view) browse.onSelectCandidate(id, view);
    else browse.onSelectCandidate(id);
  }
  const selectedRole = page?.selectedRole;
  const roleJdUrl =
    selectedRole?.jdUrl && /^https?:\/\//i.test(selectedRole.jdUrl) ? selectedRole.jdUrl : null;
  const initialDescription = selectedRole
    ? [`${selectedRole.roleLabel} · ${selectedRole.clientLabel}`, selectedRole.jdText, roleJdUrl]
        .filter(Boolean)
        .join("\n\n")
    : "";
  return {
    onHistoryMounted,
    onReviewSchedulingPlan,
    browse,
    agent,
    threadId,
    refreshSignal,
    bound,
    boundRole,
    mailCursor,
    setMailCursor,
    target,
    key,
    page,
    currentMail,
    mailPage,
    nativeMail,
    inboxEmails,
    selectedInboxEmail,
    selectedNativeMail,
    nativeMailStatus,
    draftEmail,
    people,
    selectedPerson,
    importantView,
    workflowLabels,
    importantStatus,
    sectionScope,
    sectionOffset,
    section,
    important,
    campaigns,
    detailsOffset,
    currentDetails,
    details,
    contactRegion,
    contactHeadingId,
    outbox,
    contactRead,
    showDiagnostics,
    selectedRole,
    roleJdUrl,
    initialDescription,
    selectContact,
    queryDraft,
    setQueryDraft,
    setQuery,
    offset,
    setOffset,
    refresh,
    setRefresh,
    setSelectedMail,
    read,
    setStatusSelection,
    setSectionPage,
    setDetailsPage,
  };
}

export function CrmRecruitingPanel(
  props: Props & { browse: NonNullable<Props["crmBrowse"]>; agent?: ReactNode },
) {
  const { t } = useLingui();
  const [params] = useSearchParams();
  const model = useCrmWorkbenchModel(props);
  const {
    onReviewSchedulingPlan,
    browse,
    agent,
    threadId,
    refreshSignal,
    bound,
    boundRole,
    target,
    key,
    page,
    refresh,
    read,
  } = model;
  const crmHistory = <CrmHistory model={model} />;
  const body = (
    <>
      {agent}
      {crmHistory}
    </>
  );
  const nativeShortlist = Boolean(agent && bound.nativeRoleId && browse.view === "shortlist");
  const nestedWorkspaceHeading = Boolean(
    // Results opens the role's own Contacts list, which carries the same title.
    agent &&
      (bound.role || nativeShortlist) &&
      ["contacts", "shortlist", "results"].includes(browse.view),
  );
  const candidateView = ["contacts", "shortlist"].includes(browse.view);
  return (
    <div
      className={
        nestedWorkspaceHeading
          ? "hire-standard-view hire-standard-view-native"
          : "hire-standard-view"
      }
    >
      {!nestedWorkspaceHeading ? (
        <header className="hire-section-header">
          {candidateView && (bound.title ?? page?.selectedRole?.roleLabel) ? (
            <p className="hire-section-context">{bound.title ?? page?.selectedRole?.roleLabel}</p>
          ) : null}
          <h1>
            {candidateView
              ? t`Candidates`
              : (bound.title ??
                (bound.done
                  ? (page?.selectedRole?.roleLabel ??
                    (read?.key === key && !read.loading ? t`Contacts` : null))
                  : null))}
          </h1>
          {candidateView ? (
            <div className="flex flex-wrap items-center gap-1">
              <nav aria-label={t`Candidate lists`} className="flex gap-1">
                {[
                  ["contacts", t`Contacts`],
                  ["shortlist", t`Shortlist`],
                ].map(([view, label]) => {
                  const next = new URLSearchParams(params);
                  next.set("view", view!);
                  next.delete("detail");
                  return (
                    <Link
                      key={view}
                      to={`?${next}`}
                      aria-current={browse.view === view ? "page" : undefined}
                      className={`rounded-md px-3 py-1.5 text-sm focus-visible:outline-2 focus-visible:outline-ring ${browse.view === view ? "bg-muted font-medium" : "text-muted-foreground hover:text-foreground"}`}
                    >
                      {label}
                    </Link>
                  );
                })}
              </nav>
              <RoleDetailsMenu />
            </div>
          ) : null}
          {candidateView && bound.mustHaves ? <MustHavesLine mustHaves={bound.mustHaves} /> : null}
          {page?.selectedRole ? <p>{page.selectedRole.clientLabel}</p> : null}
        </header>
      ) : null}
      {/* With a role conversation, its own panel shows the lead under the same title. */}
      {agent ? null : props.headerLead}
      {agent && !bound.done ? (
        <TabLoading />
      ) : nativeShortlist ||
        (agent && bound.role && !["sequence", "interview"].includes(browse.view)) ? (
        agent
      ) : browse.view === "shortlist" ? (
        <section className="space-y-3 py-6">
          <h2 className="font-medium">
            <Trans>Link a recruiting role to manage its shortlist.</Trans>
          </h2>
          {props.onAskChat ? (
            <Button
              variant="outline"
              onClick={() =>
                props.onAskChat?.(
                  t`Set up this CRM role’s recruiting workspace so I can manage its shortlist.`,
                )
              }
            >
              <Trans>Open role chat</Trans>
            </Button>
          ) : null}
        </section>
      ) : ["sequence", "inbox", "interview"].includes(browse.view) ? (
        <>
          <CorrespondenceTabMount
            onAskChat={props.onAskChat}
            threadId={threadId}
            onReviewSchedulingPlan={onReviewSchedulingPlan}
            view={browse.view}
            role={boundRole}
            loading={!bound.done}
            conversation={target}
            refreshSignal={refreshSignal + refresh}
            onDraftReply={
              browse.onDraftReply
                ? ({ email, ...context }) =>
                    browse.onDraftReply?.({
                      ...context,
                      threadId,
                      email: {
                        sender: email.sender,
                        recipients: email.recipients,
                        subject: email.subject,
                        date: email.date,
                      },
                    })
                : undefined
            }
            fallback={agent ? crmHistory : body}
          />
          {browse.view === "sequence" && agent ? (
            <details className="mt-6">
              <summary>
                <Trans>Outreach drafts</Trans>
              </summary>
              {agent}
            </details>
          ) : null}
        </>
      ) : (
        body
      )}
    </div>
  );
}

function CorrespondenceTabMount({
  threadId,
  onReviewSchedulingPlan,
  view,
  role,
  conversation,
  refreshSignal,
  onDraftReply,
  onAskChat,
  loading,
  fallback,
}: {
  view: RecruitingWorkspaceView;
  threadId?: string;
  onReviewSchedulingPlan?: Props["onReviewSchedulingPlan"];
  role?: Omit<RecruitingTabProps, "conversation" | "refreshSignal">;
  conversation: { groupId: string } | { botId: string };
  refreshSignal: number;
  onDraftReply?: (email: RecruitingInboxEmail) => void;
  onAskChat?: (text: string) => void;
  /** The role binding is still being read. */
  loading: boolean;
  fallback: ReactNode;
}) {
  if (!role && loading) return <TabLoading />;
  if (!role) return <>{fallback}</>;
  const props = { ...role, conversation, refreshSignal };
  if (view === "sequence") return <SequenceTab {...props} onAskChat={onAskChat} />;
  if (view === "interview")
    return (
      <InterviewTab
        {...props}
        threadId={threadId}
        onReviewSchedulingPlan={onReviewSchedulingPlan}
      />
    );
  return <InboxWithReply {...props} onDraftReply={onDraftReply} />;
}
