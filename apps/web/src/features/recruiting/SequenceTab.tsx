import { Trans, useLingui } from "@lingui/react/macro";
import type {
  RecruitingRoleCampaign,
  RecruitingSequenceInput,
  RecruitingSequenceOutput,
} from "@rakazo/contracts";
import {
  Badge,
  Button,
  NativeSelect,
  NativeSelectOption,
} from "@rakazo/ui-web";
import { ArrowLeft, Plus } from "lucide-react";
import { useCallback, useContext, useEffect, useRef, useState } from "react";
import { rememberRecruitingSequenceRead } from "../../shared/recruiting-read-cache";
import { rpc } from "../../shared/rpc";
import { CampaignObservedDetails } from "./CampaignObservedDetails";
import { useRecruitingDetail } from "./detail";
import { PersonAvatar } from "./ProfileImage";
import { SavedRecipientEmails } from "./SavedRecipientEmails";
import { SendQueue } from "./SendQueue";
import { SequenceEditor } from "./SequenceEditor";
import { SentPeople } from "./SentPeople";
import { SequenceOverview } from "./SequenceOverview";
import type { SequenceRunFilter } from "./SequenceRuns";
import { SequenceRuns } from "./SequenceRuns";
import type { RecruitingTabProps } from "./shared";
import {
  CrmGate,
  formatDate,
  LoadMore,
  RecruitingReadCacheContext,
  statusText,
  TabLoading,
  TabNotice,
  tabCacheSlot,
  useCrmCandidateCounts,
  useCrmData,
  useCrmPages,
  useKeyedPages,
  useKeyedRead,
  useRoleCrm,
} from "./shared";

// The CRM mirrors the provider's integer campaign status without defining its meaning; show it as stored.
const campaignStatus = (status: number | null) => (status === null ? "—" : String(status));

/** Campaign names may carry an internal "[role <id>]" tag; it is not for people. */
export const campaignName = (name: string) =>
  name.replace(/\s*\[role [^\]]*\]\s*/gi, " ").trim() || name;

/** Instantly's own integer statuses for a campaign and for a lead. */
export function useInstantlyStatus() {
  const { t } = useLingui();
  return {
    campaign: { 0: t`Draft`, 1: t`Active`, 2: t`Paused`, 3: t`Completed` } as Record<
      number,
      string
    >,
    lead: {
      1: t`Active`,
      2: t`Paused`,
      3: t`Completed`,
      [-1]: t`Bounced`,
      [-2]: t`Unsubscribed`,
    } as Record<number, string>,
  };
}
export const statusLabel = (labels: Record<number, string>, status: number | null) =>
  status === null ? null : (labels[status] ?? String(status));

type CampaignScope = Pick<
  RecruitingTabProps,
  "conversation" | "refreshSignal" | "readCache" | "readCacheScope"
>;

/** The role's bound Instantly campaign, read live through the conversation's connection. */
export function useRoleCampaign(
  { conversation, refreshSignal, ...cache }: CampaignScope,
  selection?: {
    campaignId?: string;
    campaignOffset?: number;
    serverId?: string;
    leadCursor?: string;
  },
  selectionScope?: string,
) {
  const target = conversation
    ? "groupId" in conversation
      ? { groupId: conversation.groupId }
      : { botId: conversation.botId }
    : null;
  return useKeyedRead<RecruitingRoleCampaign>(
    target ? JSON.stringify([target, selectionScope, selection]) : null,
    async () => rpc.recruiting.roleCampaign({ ...target!, ...selection }),
    target ? tabCacheSlot(cache, ["roleCampaign", target, selectionScope, selection]) : {},
    refreshSignal,
  );
}

type LeadCursor = { leadCursor: string; campaignId: string; serverId?: string };

/**
 * The role's campaign with its leads paged through the shared paged read: Load more appends the
 * next leads of the same campaign, and a live refresh revalidates the loaded pages in place.
 */
function useRoleCampaignPages(
  { conversation, refreshSignal, ...cache }: CampaignScope,
  selection: { campaignId?: string; campaignOffset?: number; serverId?: string } | undefined,
  selectionScope: string | undefined,
) {
  const target = conversation
    ? "groupId" in conversation
      ? { groupId: conversation.groupId }
      : { botId: conversation.botId }
    : null;
  const read = useKeyedPages<RecruitingRoleCampaign, LeadCursor>(
    target ? JSON.stringify([target, selectionScope, selection]) : null,
    async (cursor) => {
      if (!cursor) return rpc.recruiting.roleCampaign({ ...target!, ...selection });
      const next = await rpc.recruiting.roleCampaign({
        ...target!,
        ...selection,
        campaignId: cursor.campaignId,
        ...(cursor.serverId ? { serverId: cursor.serverId } : {}),
        leadCursor: cursor.leadCursor,
      });
      if (next.status !== "ready" || next.campaign?.id !== cursor.campaignId)
        throw new Error("Sequence changed");
      return next;
    },
    (page) =>
      page?.nextLeadCursor && page.campaign
        ? {
            leadCursor: page.nextLeadCursor,
            campaignId: page.campaign.id,
            ...(page.serverId ? { serverId: page.serverId } : {}),
          }
        : null,
    target ? tabCacheSlot(cache, ["roleCampaignPages", target, selectionScope, selection]) : {},
    refreshSignal,
  );
  const [first, ...rest] = read.pages ?? [];
  const data: RecruitingRoleCampaign | undefined = first && {
    ...first,
    leads: [
      ...new Map(
        [first, ...rest]
          .flatMap((page) => page.leads ?? [])
          .map((lead) => [lead.email.toLowerCase(), lead]),
      ).values(),
    ],
    nextLeadCursor: (rest.at(-1) ?? first).nextLeadCursor ?? null,
  };
  return { ...read, data };
}

/** The role's Instantly campaign and its leads; nothing when the role has none. */
export function RoleCampaignCard(props: CampaignScope) {
  const status = useInstantlyStatus();
  const read = useRoleCampaign(props);
  const campaign = read.data?.campaign;
  if (!campaign) return null;
  const label = statusLabel(status.campaign, campaign.status);
  const leads = read.data?.leads ?? [];
  return (
    <section className="mb-6 rounded-lg border border-border p-3 text-sm">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <strong className="truncate" title={campaignName(campaign.name)}>
          {campaignName(campaign.name)}
        </strong>
        {label ? (
          <Badge variant={campaign.status === 1 ? "default" : "outline"}>{label}</Badge>
        ) : null}
      </div>
      {read.data?.status === "unavailable" ? (
        <p className="mt-2 text-xs text-muted-foreground">
          <Trans>Could not read these emails.</Trans>
        </p>
      ) : null}
      {campaign.stopOnReply === false ? (
        <p role="alert" className="mt-2 text-xs text-destructive">
          <Trans>Stop on reply is off, so follow-ups keep going after a candidate replies.</Trans>
        </p>
      ) : null}
      {leads.length ? (
        <ul className="mt-2 space-y-1 text-xs text-muted-foreground">
          {leads.map((lead) => (
            <li key={lead.email} className="flex justify-between gap-2">
              <span className="truncate">{lead.email}</span>
              <span className="shrink-0">{statusLabel(status.lead, lead.status) ?? "—"}</span>
            </li>
          ))}
        </ul>
      ) : null}
    </section>
  );
}

/** Stored outreach state for the role: campaigns and per-candidate status. */
export function SequenceTab(
  props: RecruitingTabProps & {
    onAskChat?: (message: string) => void;
    /** Sends the recruiter's request into the role chat at once, for a one-click ask. */
    onSendChat?: (message: string) => void;
    onViewAnalytics?: (roleId?: string) => void;
    requestedCampaign?: { id: string; serverId?: string };
  },
) {
  const { t } = useLingui();
  const detail = useRecruitingDetail();
  const crm = useRoleCrm(props);
  const groupId =
    props.conversation && "groupId" in props.conversation ? props.conversation.groupId : undefined;
  const botId =
    props.conversation && "botId" in props.conversation ? props.conversation.botId : undefined;
  const sharedCache = useContext(RecruitingReadCacheContext);
  const readCache = props.readCache ?? sharedCache;
  const executeDraft = useCallback(
    async (command: RecruitingSequenceInput) => {
      if (!groupId && !botId) return Promise.reject(new Error("No role conversation"));
      const epoch = readCache?.epoch;
      const result = await rpc.recruiting.sequenceDraft({
        ...(groupId ? { groupId } : { botId: botId! }),
        command,
      });
      if (props.readCacheScope && result.campaign)
        rememberRecruitingSequenceRead(
          readCache,
          `${props.readCacheScope}:sequence-observation:${JSON.stringify([command.roleId, command.serverId, result.campaign.id])}`,
          result,
          epoch,
        );
      return result;
    },
    [groupId, botId, readCache, props.readCacheScope],
  );

  const instantly = useInstantlyStatus();
  const [candidateId, setCandidateId] = useState<string>();
  const [page, setPage] = useState<"overview" | "detail">("overview");
  const [editing, setEditing] = useState<{ serverId: string; campaignId?: string }>();
  const [period, setPeriod] = useState<"all" | "30" | "90">("all");
  const [runFilter, setRunFilter] = useState<SequenceRunFilter>("all");
  const [contentTab, setContentTab] = useState<"email" | "job">("email");
  const [reload, setReload] = useState(0);
  const ready = crm.status === "ready" ? crm.target : null;
  const campaigns = useCrmPages(
    crm,
    "roleCampaigns",
    ready ? { crmRoleId: ready.crmRoleId } : null,
    props,
  );
  const campaignScope = JSON.stringify([props.spaceId, props.roleId, props.conversation, ready]);
  const requestedCampaign = props.requestedCampaign?.id;
  const requestedServer = props.requestedCampaign?.serverId;
  const [chosenCampaign, setChosenCampaign] = useState<{
    scope: string;
    campaignId: string;
    campaignOffset?: number;
    serverId?: string;
  }>();
  useEffect(() => {
    setChosenCampaign(undefined);
    setCandidateId(undefined);
    setPage("overview");
    setEditing(undefined);
    setRunFilter("all");
  }, [campaignScope]);
  useEffect(() => {
    if (!requestedCampaign) return;
    setChosenCampaign({
      scope: campaignScope,
      campaignId: requestedCampaign,
      ...(requestedServer ? { serverId: requestedServer } : {}),
    });
    setPage("detail");
  }, [campaignScope, requestedCampaign, requestedServer]);
  const selection =
    chosenCampaign?.scope === campaignScope
      ? {
          campaignId: chosenCampaign.campaignId,
          ...(chosenCampaign.campaignOffset !== undefined
            ? { campaignOffset: chosenCampaign.campaignOffset }
            : {}),
          ...(chosenCampaign.serverId ? { serverId: chosenCampaign.serverId } : {}),
        }
      : undefined;
  const selectedCampaignId = selection?.campaignId ?? requestedCampaign;
  const selectedServerId = selection ? selection.serverId : requestedServer;
  const savedSelection = selectedCampaignId && !selectedServerId ? selectedCampaignId : null;
  const roleCampaign = useRoleCampaignPages(
    {
      ...props,
      conversation: savedSelection ? undefined : props.conversation,
      refreshSignal: (props.refreshSignal ?? 0) + reload,
    },
    selection,
    // Only a chosen campaign belongs to the CRM scope; the role's own campaign is read once
    // instead of again when the CRM binding finishes loading.
    selection ? campaignScope : undefined,
  );
  const savedRead = useCrmData(
    crm,
    "roleCampaigns",
    savedSelection && ready
      ? {
          crmRoleId: ready.crmRoleId,
          campaignId: savedSelection,
          limit: 25,
        }
      : null,
    props,
  );
  const savedCampaign = savedRead.data?.items.find((row) => row.id === savedSelection);
  const savedLeads = useCrmPages(
    crm,
    "campaignLeads",
    savedCampaign ? { campaignId: savedCampaign.id } : null,
    props,
  );
  const savedRows = savedLeads.data?.items ?? [];
  const savedCounts =
    savedCampaign && savedLeads.data
      ? {
          contacted:
            page === "detail"
              ? savedRows.length
              : savedRows.filter((row) => row.lastContactAt !== null).length,
          active: savedRows.some((row) => row.status !== null)
            ? savedRows.filter((row) => row.status === 1).length
            : null,
          opened: savedRows.some((row) => row.openCount !== null)
            ? savedRows.filter((row) => (row.openCount ?? 0) > 0).length
            : null,
          replied: savedRows.some((row) => row.replyCount !== null)
            ? savedRows.filter((row) => (row.replyCount ?? 0) > 0).length
            : null,
          interested: savedRows.some((row) => row.interestStatus !== null)
            ? savedRows.filter(
                (row) => row.interestStatus !== null && [1, 2, 3, 4].includes(row.interestStatus),
              ).length
            : null,
          bounced: savedRows.some((row) => row.status !== null)
            ? savedRows.filter((row) => row.status === -1).length
            : null,
        }
      : undefined;
  const draftServerId =
    roleCampaign.data?.status === "unavailable" && !roleCampaign.data.selectionRequired
      ? undefined
      : roleCampaign.data?.serverId;
  // The role's emails are read beside its campaign, not after it: without a chosen campaign the
  // server reads the role's own mail server (stage 12-18: the page waited 1.2–1.5 s for the
  // campaign before asking for its emails). They show once the campaign names that server.
  const draftRead = useKeyedRead<RecruitingSequenceOutput>(
    (groupId || botId) && !(roleCampaign.data && !draftServerId)
      ? JSON.stringify([campaignScope, selection?.serverId ?? null])
      : null,
    async () =>
      executeDraft({
        operation: "read",
        roleId: props.roleId,
        ...(selection?.serverId ? { serverId: selection.serverId } : {}),
      }),
    {},
    [props.refreshSignal, reload],
  );
  const nativeDrafts = { data: draftServerId ? draftRead.data : undefined };
  // An action's answer still applies after a live refresh; only a scope change discards it.
  const runScope = JSON.stringify([campaignScope, selection]);
  const runScopeRef = useRef(runScope);
  runScopeRef.current = runScope;
  const campaign = roleCampaign.data;
  const leadStatus = new Map(
    (roleCampaign.data?.leads ?? []).map((lead) => [
      lead.email.toLowerCase(),
      statusLabel(instantly.lead, lead.status),
    ]),
  );
  const people = useCrmPages(
    crm,
    "candidates",
    ready ? { crmRoleId: ready.crmRoleId } : null,
    props,
  );
  const details = useCrmData(crm, "candidateDetails", candidateId ? { candidateId } : null, props);
  const totals = useCrmCandidateCounts(
    crm,
    ready ? { crmRoleId: ready.crmRoleId } : null,
    props,
    (person) => person.outreachStatus,
  );
  // Until every page is totalled (or if that read fails), count the rows already loaded.
  const loadedCounts = new Map<string, number>();
  for (const person of people.data?.items ?? [])
    loadedCounts.set(person.outreachStatus, (loadedCounts.get(person.outreachStatus) ?? 0) + 1);
  const counts = totals.data?.counts ?? loadedCounts;
  const selected = people.data?.items.find((person) => person.candidateId === candidateId);
  const roleLeadCampaigns =
    ready && details.data && details.data.candidateId === candidateId
      ? details.data.campaignAssociations.leadCampaigns.filter(
          ({ campaign }) =>
            campaign?.crmRoleId === ready.crmRoleId && campaign.clientId === ready.crmClientId,
        )
      : [];

  const live = campaign?.status === "ready" ? campaign.campaign : null;
  const draftCampaign = nativeDrafts.data?.campaign;
  const sentTotal = live ? (campaign?.stats?.sent ?? null) : null;
  const openEditor = (campaignId?: string) => {
    const serverId = draftServerId;
    if (serverId) setEditing({ serverId, ...(campaignId ? { campaignId } : {}) });
  };
  if (editing)
    return (
      <SequenceEditor
        key={`${props.roleId}:${editing.campaignId ?? "new"}`}
        roleId={props.roleId}
        spaceId={props.spaceId}
        serverId={editing.serverId}
        expectedCampaignId={editing.campaignId}
        mode={editing.campaignId ? "edit" : "new"}
        observedDetails={live?.id === editing.campaignId ? live?.observedDetails : undefined}
        execute={executeDraft}
        onAskAgent={props.onAskChat}
        onDone={() => {
          setEditing(undefined);
          setReload((value) => value + 1);
        }}
      />
    );
  const analyticsHref = `/app?view=analytics&role=${encodeURIComponent(props.roleId)}`;
  return (
    <section aria-label={t`Emails`} className="min-w-0 space-y-5">
      <header className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          {page === "detail" ? (
            <Button
              variant="link"
              className="mb-1 h-auto p-0 text-xs text-muted-foreground"
              onClick={() => setPage("overview")}
            >
              <ArrowLeft size={12} aria-hidden />
              <Trans>Emails</Trans>
            </Button>
          ) : (
            <p className="mb-1 text-xs text-muted-foreground">
              <Trans>Emails</Trans>
            </p>
          )}
          <h2 className="truncate text-xl font-semibold leading-snug">
            {page === "detail" ? t`Email details` : t`Overview`}
          </h2>
          {ready?.roleLabel ? (
            <p className="mt-1 text-xs text-muted-foreground">{ready.roleLabel}</p>
          ) : null}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <NativeSelect
            aria-label={t`Date range`}
            value={period}
            onChange={(event) => setPeriod(event.target.value as typeof period)}
          >
            <NativeSelectOption value="all">{t`All time`}</NativeSelectOption>
            <NativeSelectOption value="30">{t`Last 30 days`}</NativeSelectOption>
            <NativeSelectOption value="90">{t`Last 90 days`}</NativeSelectOption>
          </NativeSelect>
          {props.onViewAnalytics ? (
            <Button variant="outline" onClick={() => props.onViewAnalytics?.(props.roleId)}>
              <Trans>View analytics</Trans>
            </Button>
          ) : (
            <Button variant="outline" nativeButton={false} render={<a href={analyticsHref} />}>
              <Trans>View analytics</Trans>
            </Button>
          )}
          {page === "overview" ? (
            <>
              {live && draftServerId ? (
                <Button variant="outline" onClick={() => openEditor(live.id)}>
                  <Trans>View emails</Trans>
                </Button>
              ) : null}
              <Button
                onClick={() =>
                  props.onAskChat?.(
                    t`Draft outreach emails for this role from its saved brief. Show every email for review; do not add recipients or send.`,
                  )
                }
                disabled={!props.onAskChat}
              >
                <Plus size={14} aria-hidden />
                <Trans>Draft emails</Trans>
              </Button>
            </>
          ) : (
            <>
              <Button
                variant="outline"
                disabled={!live || !draftServerId}
                onClick={() => openEditor(live?.id)}
              >
                <Trans>View emails</Trans>
              </Button>
              {props.onAskChat ? (
                <Button
                  disabled={!live}
                  onClick={() =>
                    props.onAskChat?.(
                      t`Prepare to send the saved emails "${live?.name}" in this role to more people. Show the exact recipients and emails before any send. If these emails cannot be identified uniquely, ask me which ones. Do not use other emails.`,
                    )
                  }
                >
                  <Plus size={14} aria-hidden />
                  <Trans>Add contacts</Trans>
                </Button>
              ) : null}
            </>
          )}
        </div>
      </header>
      <CrmGate crm={crm} />
      {roleCampaign.loading ? <TabLoading /> : null}
      {roleCampaign.failed ? (
        <TabNotice alert>
          <Trans>Could not read these emails. Try refreshing.</Trans>
        </TabNotice>
      ) : null}
      <SendQueue
        key={JSON.stringify([props.roleId, campaign?.serverId, campaign?.campaign?.id])}
        campaign={campaign}
        onAskChat={props.onSendChat ?? props.onAskChat}
        onPause={
          campaign?.status === "ready" && campaign.serverId && campaign.campaign
            ? async () => {
                await executeDraft({
                  operation: "pause",
                  roleId: props.roleId,
                  serverId: campaign.serverId!,
                  campaignId: campaign.campaign!.id,
                });
                setReload((value) => value + 1);
              }
            : undefined
        }
        onPreview={
          campaign?.status === "ready" && campaign.serverId && campaign.campaign
            ? async () => {
                const result = await executeDraft({
                  operation: "preview_send_now",
                  roleId: props.roleId,
                  serverId: campaign.serverId!,
                  campaignId: campaign.campaign!.id,
                });
                if (!result.sendNowPreview) throw new Error("Queued emails could not be read.");
                return result.sendNowPreview;
              }
            : undefined
        }
        onSendNow={
          campaign?.status === "ready" && campaign.serverId && campaign.campaign
            ? async (preview, pressId) => {
                await executeDraft({
                  operation: "send_now",
                  roleId: props.roleId,
                  serverId: campaign.serverId!,
                  campaignId: campaign.campaign!.id,
                  clientNonce: pressId,
                  recipients: preview.emails.map((row) => row.email),
                  expectedRevision: preview.revision,
                });
                setReload((value) => value + 1);
              }
            : undefined
        }
      />
      {draftCampaign && live?.id && draftCampaign.id === live.id ? (
        <SavedRecipientEmails emails={draftCampaign.recipientEmails} />
      ) : null}
      {!live && !nativeDrafts.data?.campaign && nativeDrafts.data?.savedEmail?.length ? (
        <section aria-label={t`Saved email`} className="space-y-4 rounded-xl border p-5">
          {nativeDrafts.data.savedEmail.map((step, index) => (
            <article key={`${index}:${step.subject}`} className="space-y-1">
              <p className="text-xs text-muted-foreground">
                {index === 0 ? t`Email 1` : t`Email ${index + 1}, day ${step.delay_days}`}
              </p>
              <h3 className="text-sm font-medium">{step.subject}</h3>
              <p className="whitespace-pre-wrap break-words text-sm leading-relaxed">{step.body}</p>
            </article>
          ))}
        </section>
      ) : null}
      <SequenceOverview
        campaign={campaign}
        replied={campaign?.stats?.replied ?? null}
        period={period}
        detail={page === "detail"}
        onMetric={page === "detail" ? setRunFilter : undefined}
        sendDates={null}
        sendContext={sentTotal != null ? t`Sent (all time): ${sentTotal}` : undefined}
        overviewCounts={!live ? savedCounts : undefined}
        overviewPartial={
          !live &&
          (savedLeads.hasMore ||
            savedRows.some(
              (row) =>
                row.status === null ||
                row.interestStatus === null ||
                row.openCount === null ||
                row.replyCount === null,
            ))
        }
      />
      {page === "overview" ? (
        <SentPeople
          spaceId={props.spaceId}
          roleId={props.roleId}
          refreshSignal={(props.refreshSignal ?? 0) + reload}
        />
      ) : null}
      {!live && savedCampaign ? (
        <section aria-label={t`Contacts`} className="rounded-xl border bg-card">
          <div className="flex items-center justify-between border-b p-4 text-sm">
            <Badge variant="outline">
              {statusLabel(instantly.campaign, savedCampaign.status) || "—"}
            </Badge>
            <span className="text-muted-foreground">{formatDate(savedCampaign.syncedAt)}</span>
          </div>
          {savedRows
            .filter(
              (row) =>
                runFilter === "all" ||
                (runFilter === "active" && row.status === 1) ||
                (runFilter === "bounced" && row.status === -1) ||
                (runFilter === "interested" &&
                  row.interestStatus !== null &&
                  [1, 2, 3, 4].includes(row.interestStatus)),
            )
            .map((row) => (
              <div key={row.id} className="flex items-center gap-3 border-b p-4 text-sm">
                {row.person && (row.person.name || row.person.email) ? (
                  <PersonAvatar
                    name={row.person.name || row.person.email!}
                    src={row.person.profileImageUrl}
                    size="sm"
                  />
                ) : null}
                <div className="min-w-0 flex-1">
                  <p className="truncate">
                    {row.person?.name || row.person?.email || t`Not reported`}
                  </p>
                  <p className="truncate text-xs text-muted-foreground">{row.person?.email}</p>
                </div>
                <span>{statusLabel(instantly.lead, row.status) || "—"}</span>
                <span>{formatDate(row.lastContactAt)}</span>
              </div>
            ))}
          {savedLeads.loading ? <TabLoading /> : null}
          {savedLeads.failed ? (
            <TabNotice alert>
              <Trans>Could not load candidate records. Try refreshing.</Trans>
            </TabNotice>
          ) : null}
          <LoadMore pages={savedLeads} />
        </section>
      ) : savedSelection && savedRead.failed ? (
        <TabNotice alert>
          <Trans>Could not read these emails. Try refreshing.</Trans>
        </TabNotice>
      ) : savedSelection && savedRead.loading ? (
        <TabLoading />
      ) : savedSelection && savedRead.data && !savedCampaign ? (
        <TabNotice>
          <Trans>These emails are not saved for this role.</Trans>
        </TabNotice>
      ) : campaign?.status === "ready" && campaign.campaign ? (
        <>
          <div className="flex items-center gap-1 border-b">
            <Button
              variant={contentTab === "email" ? "secondary" : "ghost"}
              aria-pressed={contentTab === "email"}
              onClick={() => setContentTab("email")}
            >
              <Trans>Email</Trans>
            </Button>
            <Button
              variant={contentTab === "job" ? "secondary" : "ghost"}
              aria-pressed={contentTab === "job"}
              onClick={() => setContentTab("job")}
            >
              <Trans>Job Posting</Trans>
            </Button>
          </div>
          {contentTab === "email" ? (
            <CampaignObservedDetails
              details={campaign.campaign.observedDetails}
              sender={campaign.campaign.eaccount}
              stopOnReply={campaign.campaign.stopOnReply}
              status={campaign.campaign.status}
            />
          ) : (
            <section aria-label={t`Job posting`} className="rounded-xl border p-5">
              <h3 className="text-lg font-semibold">{ready?.roleLabel ?? t`Role brief`}</h3>
              {nativeDrafts.data?.roleBrief?.fields.some((field) => field.value !== null) ? (
                <dl className="mt-4 space-y-4">
                  {nativeDrafts.data.roleBrief.fields
                    .filter((field) => field.value !== null)
                    .map((field) => (
                      <div key={field.key}>
                        <dt className="text-xs text-muted-foreground">
                          {(
                            {
                              location: t`Location`,
                              title: t`Role`,
                              salary_range: t`Salary`,
                              employment_type: t`Employment`,
                              company: t`Company`,
                              responsibilities: t`Responsibilities`,
                              requirements: t`Requirements`,
                            } as Record<string, string>
                          )[field.key] ?? t`Role details`}
                        </dt>
                        <dd className="mt-1 whitespace-pre-wrap break-words text-sm leading-relaxed">
                          {field.value}
                        </dd>
                        {field.state !== "known" ? (
                          <p className="mt-1 text-xs text-muted-foreground">
                            {field.state === "conflict" ? t`Conflicting information` : t`Unknown`}
                          </p>
                        ) : null}
                      </div>
                    ))}
                </dl>
              ) : (
                <p className="mt-3 text-sm text-muted-foreground">
                  <Trans>No saved job posting details were returned for this role.</Trans>
                </p>
              )}
              {props.onAskChat ? (
                <Button
                  className="mt-4"
                  variant="outline"
                  onClick={() =>
                    props.onAskChat?.(
                      t`Show this role's saved job posting and requirements for review. Do not publish or send it.`,
                    )
                  }
                >
                  <Trans>Review role brief</Trans>
                </Button>
              ) : null}
            </section>
          )}
          <SequenceRuns
            campaign={campaign}
            people={people.data?.items ?? []}
            onResponse={
              campaign.serverId && campaign.campaign
                ? async (email, response) => {
                    const scope = runScope;
                    const result = await executeDraft({
                      operation: "response",
                      roleId: props.roleId,
                      serverId: campaign.serverId!,
                      campaignId: campaign.campaign!.id,
                      email,
                      response,
                    });
                    if (runScopeRef.current !== scope) throw new Error("Sequence changed");
                    if (result.response?.state === "saved") setReload((value) => value + 1);
                    return result.response?.state ?? "pending";
                  }
                : undefined
            }
            filter={runFilter}
            onFilter={setRunFilter}
            onOpenContact={(person) => {
              if (detail)
                detail.open({
                  view: "thread",
                  person,
                  crm: !person.searchCandidateKey,
                  role: {
                    roleId: props.roleId,
                    spaceId: props.spaceId,
                    conversation: props.conversation,
                  },
                });
              else setCandidateId(person.candidateId);
            }}
            onLoadMore={campaign.nextLeadCursor ? roleCampaign.loadMore : undefined}
            loadingMore={roleCampaign.loadingMore}
          />
          {roleCampaign.moreFailed ? (
            <TabNotice alert>
              <Trans>Could not load more people. Try again.</Trans>
            </TabNotice>
          ) : null}
        </>
      ) : null}
      {campaigns.loading || people.loading ? <TabLoading /> : null}
      {campaigns.failed || people.failed ? (
        <TabNotice alert>
          <Trans>Could not load candidate records. Try refreshing.</Trans>
        </TabNotice>
      ) : null}
      {people.data && page === "overview" ? (
        <details className="mt-6 rounded-xl border p-4">
          <summary className="cursor-pointer text-sm font-medium">
            <Trans>Role contact status</Trans>
          </summary>
          <section aria-label={t`Outreach status`}>
            <h3 className="mb-2 text-sm font-semibold">
              <Trans>Outreach status</Trans>
            </h3>
            {counts.size ? (
              <ul className="mb-3 flex flex-wrap gap-2">
                {[...counts].map(([status, count]) => (
                  <li key={status}>
                    <Badge variant="outline">
                      {statusText(status)} · {count}
                    </Badge>
                  </li>
                ))}
              </ul>
            ) : people.data.items.length ? null : (
              <TabNotice>
                <Trans>No contacts for this role yet.</Trans>
              </TabNotice>
            )}
            <div className="grid grid-cols-1 gap-4 md:grid-cols-[minmax(0,1fr)_minmax(0,1.4fr)]">
              <ul className="divide-y divide-border rounded-lg border border-border">
                {people.data.items.map((person) => (
                  <li key={person.candidateId}>
                    <button
                      type="button"
                      aria-pressed={candidateId === person.candidateId}
                      className="flex w-full items-center justify-between gap-2 p-3 text-start text-sm hover:bg-muted aria-pressed:bg-muted"
                      onClick={() => setCandidateId(person.candidateId)}
                    >
                      <span className="truncate font-medium" title={person.name}>
                        {person.name}
                      </span>
                      <span className="shrink-0 text-xs text-muted-foreground">
                        {statusText(person.outreachStatus)}
                        {person.email && leadStatus.get(person.email.toLowerCase())
                          ? ` · ${leadStatus.get(person.email.toLowerCase())}`
                          : ""}
                      </span>
                    </button>
                  </li>
                ))}
                {people.hasMore ? (
                  <li className="px-3 pb-3">
                    <LoadMore pages={people} />
                  </li>
                ) : null}
              </ul>
              {selected ? (
                <section aria-label={t`Messages`} className="space-y-3">
                  <h4 className="font-semibold">
                    {detail ? (
                      <Button
                        variant="link"
                        className="h-auto p-0 font-semibold"
                        onClick={() =>
                          detail.open({
                            view: "thread",
                            person: selected,
                            role: {
                              roleId: props.roleId,
                              spaceId: props.spaceId,
                              conversation: props.conversation,
                            },
                          })
                        }
                      >
                        {selected.name}
                      </Button>
                    ) : (
                      selected.name
                    )}
                  </h4>
                  {details.loading ? <TabLoading /> : null}
                  {details.failed ? (
                    <TabNotice alert>
                      <Trans>Could not load candidate records. Try refreshing.</Trans>
                    </TabNotice>
                  ) : null}
                  {roleLeadCampaigns.length ? (
                    <ul className="flex flex-wrap gap-2 text-xs">
                      {roleLeadCampaigns.map((lead) => (
                        <li key={lead.leadId}>
                          <Badge variant="secondary">
                            {lead.campaign?.name ? campaignName(lead.campaign.name) : t`Not synced`}
                            {lead.campaign ? ` · ${campaignStatus(lead.campaign.status)}` : ""}
                          </Badge>
                        </li>
                      ))}
                    </ul>
                  ) : null}
                  {details.data ? (
                    <TabNotice>
                      <Trans>No emails sent yet.</Trans>
                    </TabNotice>
                  ) : null}
                </section>
              ) : null}
            </div>
          </section>
        </details>
      ) : null}
    </section>
  );
}
