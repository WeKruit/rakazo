import { Plural, Trans, useLingui } from "@lingui/react/macro";
import {
  Button,
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@rakazo/ui-web";
import { Bookmark } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { ListPager } from "../../shared/components/ListPager";
import { readRecruitingPanelState } from "../../shared/right-panel-state";
import { AddToSequenceDialog } from "./AddToSequenceDialog";
import { CandidateDirectory } from "./CandidateDirectory";
import type { RecruitingDetailTarget } from "./detail";
import { pendingDetailTarget, useRecruitingDetail } from "./detail";
import { BulkFindEmail, emailLookup } from "./FindEmail";
import { candidateSections } from "./profile";
import { candidateSelection, SelectedCandidatesBar } from "./SelectedCandidatesBar";
import { ShortlistSaveError } from "./ShortlistSaveError";
import type { useRecruitingWorkspace } from "./useRecruitingWorkspace";
import type { RoleCandidate } from "./useRoleCandidates";

/** One saved pool powers table, cards, board, selection and the native review handoff. */
export function ShortlistDirectory({
  model,
}: {
  model: ReturnType<typeof useRecruitingWorkspace>;
}) {
  const { t } = useLingui();
  const { candidatePage, workspace, candidateFresh, shortlistPending, shortlistView, onAskChat } =
    model;
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  const [enroll, setEnroll] = useState(false);
  const [review, setReview] = useState<"all" | "selected" | null>(null);
  const scope = JSON.stringify([workspace?.role.id, model.candidateFilters]);
  useEffect(() => {
    setSelected(new Set());
    setReview(null);
  }, [scope]);
  const rows = useMemo(
    () =>
      (candidatePage?.items ?? []).map(
        (candidate): RoleCandidate => ({
          key: candidate.candidateKey,
          name: candidate.name,
          title: candidate.title,
          location: candidate.location,
          linkedinUrl: candidate.linkedinUrl,
          email: candidate.email ?? candidateSections(candidate.latestSource?.report?.fields).email,
          sourced: candidate,
          crm: null,
        }),
      ),
    [candidatePage?.items],
  );
  const conversation = model.groupId
    ? { groupId: model.groupId }
    : model.botId
      ? { botId: model.botId }
      : undefined;
  const detail = useRecruitingDetail(rows);
  const findEmails =
    conversation && workspace
      ? emailLookup(conversation, workspace.role.id, () =>
          model.setFeedbackRefresh((value) => value + 1),
        )
      : undefined;
  function target(index: number): RecruitingDetailTarget | undefined {
    const row = rows[index];
    if (!row?.sourced || !workspace) return undefined;
    const candidate = row.sourced;
    return {
      view: "contact",
      collection: { label: shortlistView ? t`Shortlist` : t`Contacts`, index, total: rows.length },
      crm: false,
      candidate,
      criterionRevision: workspace.revision,
      role: {
        roleId: workspace.role.id,
        spaceId: workspace.role.spaceId,
        conversation,
      },
      person: {
        candidateId: candidate.candidateKey,
        roles: [
          {
            id: workspace.role.id,
            title: workspace.role.title,
            shortlisted: candidate.shortlisted,
          },
        ],
        name: row.name ?? row.email ?? t`Unnamed candidate`,
        email: row.email,
        title: candidate.title,
        company: candidate.company,
        location: candidate.location,
        linkedinUrl: candidate.linkedinUrl,
      },
      actions: {
        ...(findEmails ? { findEmail: () => findEmails([candidate.candidateKey]) } : {}),
        shortlist: {
          shortlisted: candidate.shortlisted,
          set: (value) => model.setShortlist(candidate, value),
        },
      },
      walk: (step) => target(index + step),
    };
  }
  useEffect(() => {
    if (!detail?.pending) return;
    for (let index = 0; index < rows.length; index++) {
      const candidate = target(index);
      const restored = candidate && pendingDetailTarget(candidate, detail.pending);
      if (restored) return detail.restore(restored);
    }
  }, [rows, detail?.pending]);
  if (!candidatePage || !workspace) return null;
  const chosen = rows.filter((row) => selected.has(row.key));
  const count = review === "all" ? candidatePage.counts.shortlisted : chosen.length;
  const names = chosen
    .map((row) => [row.name ?? row.email ?? t`Unnamed candidate`, row.linkedinUrl].filter(Boolean).join(" · "))
    .join("\n");
  return (
    <section
      className="min-w-0 space-y-3"
      aria-label={shortlistView ? t`Shortlist` : t`Saved candidates`}
    >
      <header className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-sm tabular-nums">
          {shortlistView ? (
            <Trans>{candidatePage.total} shortlisted candidates</Trans>
          ) : (
            <Trans>{candidatePage.total} saved candidates</Trans>
          )}
        </p>
        {shortlistView ? (
          <Button
            variant="outline"
            size="sm"
            disabled={!onAskChat || !candidatePage.counts.shortlisted || !candidateFresh}
            onClick={() => setReview("all")}
          >
            <Trans>Request review</Trans>
          </Button>
        ) : null}
      </header>
      <SelectedCandidatesBar
        roleId={workspace.role.id}
        chosen={chosen}
        roleTitle={workspace.role.title}
        onAskChat={onAskChat}
        onClear={() => setSelected(new Set())}
      >
        <Button
          size="sm"
          variant="outline"
          disabled={!onAskChat || !candidateFresh}
          onClick={() => setEnroll(true)}
        >
          <Trans>Email them</Trans>
        </Button>
        <Button
          size="sm"
          variant="outline"
          disabled={!onAskChat || !candidateFresh}
          onClick={() => setReview("selected")}
        >
          <Trans>Request review</Trans>
        </Button>
        {findEmails ? (
          <BulkFindEmail
            find={findEmails}
            candidates={chosen.flatMap((row) => (row.sourced && !row.email ? [row.sourced] : []))}
          />
        ) : null}
      </SelectedCandidatesBar>
      {!rows.length ? (
        <div className="space-y-3 py-8 text-sm text-muted-foreground">
          <p>
            {shortlistView ? (
              candidatePage.counts.shortlisted === 0 ? (
                <Trans>No shortlisted candidates yet.</Trans>
              ) : (
                <Trans>No shortlisted candidates match these filters.</Trans>
              )
            ) : (
              <Trans>No candidates yet</Trans>
            )}
          </p>
          {shortlistView && model.onBrowseCandidates ? (
            <Button
              size="sm"
              variant="outline"
              onClick={() => {
                model.setCandidateFilters(() => readRecruitingPanelState(null).filters);
                model.onBrowseCandidates?.();
              }}
            >
              <Trans>Browse all candidates</Trans>
            </Button>
          ) : null}
        </div>
      ) : null}
      <CandidateDirectory
        rows={rows}
        criterionRevision={workspace.revision}
        board={shortlistView}
        selection={{ keys: selected, set: setSelected }}
        selectedKey={model.selection?.candidateKey}
        onOpen={(row, index, trigger) => {
          const next = target(index);
          if (detail && next) detail.open(next);
          else if (row.sourced) model.selectCandidate(row.sourced, trigger as HTMLButtonElement);
        }}
        renderActions={(row) => (
          <Button
            size="sm"
            variant="ghost"
            aria-pressed={row.sourced!.shortlisted}
            disabled={!candidateFresh || shortlistPending !== null}
            aria-label={
              row.sourced!.shortlisted
                ? t`Remove ${row.name ?? row.email} from shortlist`
                : t`Add ${row.name ?? row.email} to shortlist`
            }
            onClick={() => model.setShortlist(row.sourced!, !row.sourced!.shortlisted)}
          >
            <Bookmark
              size={15}
              aria-hidden
              fill={row.sourced!.shortlisted ? "currentColor" : "none"}
            />
          </Button>
        )}
      />
      {model.shortlistFailed ? (
        <p role="alert">
          <ShortlistSaveError />
        </p>
      ) : null}
      <footer className="sticky bottom-0 z-20 flex min-h-12 items-center justify-between gap-2 border-t bg-background py-2 text-sm">
        <span className="tabular-nums text-muted-foreground">
          {shortlistView ? (
            <Plural
              value={candidatePage.total}
              _1="# shortlisted candidate"
              other="# shortlisted candidates"
            />
          ) : (
            <Plural value={candidatePage.total} _1="# saved candidate" other="# saved candidates" />
          )}
        </span>
        <ListPager
          page={model.candidatePageIndex}
          pageCount={Math.ceil(candidatePage.total / 30)}
          onPage={model.goToCandidatePage}
          disabled={model.candidateLoading}
        />
      </footer>
      <AddToSequenceDialog
        open={enroll}
        onOpenChange={setEnroll}
        roleId={workspace.role.id}
        people={chosen.map((row) => ({
          key: row.key,
          name: row.name ?? row.email ?? t`Unnamed candidate`,
          email: row.email,
          linkedinUrl: row.linkedinUrl,
        }))}
        onContinue={(message) => onAskChat?.(message, candidateSelection(workspace.role.id, chosen))}
      />
      <Dialog open={review !== null} onOpenChange={(open) => !open && setReview(null)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>
              <Trans>Request review</Trans>
            </DialogTitle>
          </DialogHeader>
          <p className="break-words text-sm">
            {review === "all" ? (
              <Trans>
                Review all {count} shortlisted candidates for {workspace.role.title}?
              </Trans>
            ) : (
              <Trans>
                Review {count} selected candidates for {workspace.role.title}?
              </Trans>
            )}
          </p>
          <DialogFooter>
            <Button variant="outline" onClick={() => setReview(null)}>
              <Trans>Cancel</Trans>
            </Button>
            <Button
              disabled={!onAskChat || !candidateFresh || count === 0}
              onClick={() => {
                if (review === "all") onAskChat?.(t`Re-check all ${count} shortlisted candidates for ${workspace.role.title} against this role's latest requirements. Save the results; do not send outreach or change approvals.`);
                else onAskChat?.(`${workspace.role.title}\n${t`Re-check only these ${count} selected candidates against this role's latest requirements. Save the results; do not send outreach or change approvals.`}\n${names}`,
                  candidateSelection(workspace.role.id, chosen),
                );
                setReview(null);
              }}
            >
              <Trans>Continue in chat</Trans>
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </section>
  );
}
