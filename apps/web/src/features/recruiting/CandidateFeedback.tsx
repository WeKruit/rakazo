import { Trans, useLingui } from "@lingui/react/macro";
import type { RecruitingFeedbackRecord, RecruitingSearchQualityOutput } from "@rakazo/contracts";
import { Button, NativeSelect, NativeSelectOption, Textarea } from "@rakazo/ui-web";
import { useEffect, useRef, useState } from "react";
import type { RecruitingReadCache } from "../../shared/recruiting-read-cache";
import { rpc } from "../../shared/rpc";
import { useUnsavedChangesWarning } from "../../shared/unsaved-changes";
import { useKeyedRead } from "./shared";
import type { CandidateDiscussionContext, CandidateFeedback, Props } from "./workspace-types";
export function CandidateFeedbackForm({
  candidate,
  recipients,
  onSend,
  onAccessError,
  onRecorded,
  disabled = false,
}: {
  candidate: CandidateDiscussionContext;
  recipients: Props["candidateFeedbackRecipients"];
  onSend: NonNullable<Props["onCandidateFeedback"]>;
  onAccessError: (error: unknown) => void;
  onRecorded: () => void;
  disabled?: boolean;
}) {
  const { t } = useLingui();
  const [open, setOpen] = useState(false);
  const [choice, setChoice] = useState<CandidateFeedback["choice"] | "">("");
  const [reason, setReason] = useState("");
  const [recipientBotId, setRecipientBotId] = useState(recipients?.[0]?.id);
  const [pending, setPending] = useState(false);
  const [failed, setFailed] = useState(false);
  const [sent, setSent] = useState(false);
  useUnsavedChangesWarning(open && Boolean(reason.trim()));
  const reasonRequired = choice === "good_example" || choice === "not_fit";
  const scope = useRef({ active: true, busy: false, generation: 0 });
  const attempt = useRef<
    (CandidateFeedback & { candidate: CandidateDiscussionContext; clientNonce: string }) | null
  >(null);
  const recipientUnavailable =
    recipients !== undefined && !recipients.some((member) => member.id === recipientBotId);
  useEffect(() => {
    if (!recipientUnavailable) return;
    scope.current.generation++;
    setSent(false);
    setFailed(false);
  }, [recipientUnavailable]);
  useEffect(() => {
    scope.current.active = true;
    return () => {
      scope.current.active = false;
      scope.current.generation++;
    };
  }, []);
  function edited() {
    scope.current.generation++;
    setSent(false);
    setFailed(false);
  }
  async function submit() {
    if (
      disabled ||
      scope.current.busy ||
      recipientUnavailable ||
      !choice ||
      (reasonRequired && !reason.trim())
    )
      return;
    const generation = scope.current.generation;
    if (
      attempt.current?.choice !== choice ||
      attempt.current.reason !== reason ||
      attempt.current.recipientBotId !== recipientBotId
    )
      attempt.current = {
        candidate,
        choice,
        reason,
        ...(recipientBotId ? { recipientBotId } : {}),
        clientNonce: crypto.randomUUID(),
      };
    const submission = attempt.current;
    scope.current.busy = true;
    setPending(true);
    setFailed(false);
    setSent(false);
    try {
      const { candidate: originalCandidate, clientNonce, ...feedback } = submission;
      const accepted = await onSend(originalCandidate, feedback, clientNonce);
      if (!scope.current.active) return;
      if (accepted) {
        attempt.current = null;
        onRecorded();
      }
      if (scope.current.generation !== generation) return;
      if (accepted) {
        setChoice("");
        setReason("");
        setSent(true);
      } else setFailed(true);
    } catch (error) {
      if (!scope.current.active) return;
      onAccessError(error);
      if (scope.current.generation === generation) setFailed(true);
    } finally {
      scope.current.busy = false;
      if (scope.current.active) setPending(false);
    }
  }
  return (
    <div className="hire-candidate-feedback space-y-2">
      <Button size="sm" variant="outline" aria-expanded={open} onClick={() => setOpen(!open)}>
        <Trans>Give feedback</Trans>
      </Button>
      {open ? (
        <form
          className="space-y-2"
          onSubmit={(event) => {
            event.preventDefault();
            void submit();
          }}
        >
          {recipients && recipients.length > 1 ? (
            <NativeSelect
              className="[&_select]:text-base"
              aria-label={t`Send to`}
              aria-invalid={recipientUnavailable || undefined}
              required
              value={recipientBotId ?? ""}
              onChange={(event) => {
                edited();
                setRecipientBotId(event.target.value);
              }}
            >
              {recipientUnavailable ? (
                <NativeSelectOption value={recipientBotId ?? ""} disabled>
                  <Trans>Selected recipient unavailable</Trans>
                </NativeSelectOption>
              ) : null}
              {recipients.map((member) => (
                <NativeSelectOption key={member.id} value={member.id}>
                  {member.name}
                </NativeSelectOption>
              ))}
            </NativeSelect>
          ) : recipientUnavailable ? (
            <p role="alert">
              <Trans>Selected recipient unavailable</Trans>
            </p>
          ) : null}
          <NativeSelect
            className="[&_select]:text-base"
            aria-label={t`Feedback`}
            required
            value={choice}
            onChange={(event) => {
              edited();
              setChoice(event.target.value as CandidateFeedback["choice"] | "");
            }}
          >
            <NativeSelectOption value="">
              <Trans>Choose feedback</Trans>
            </NativeSelectOption>
            <NativeSelectOption value="good_example">
              <Trans>Good example</Trans>
            </NativeSelectOption>
            <NativeSelectOption value="not_fit">
              <Trans>Not a fit</Trans>
            </NativeSelectOption>
            <NativeSelectOption value="skip">
              <Trans>Skip for now</Trans>
            </NativeSelectOption>
            <NativeSelectOption value="hold">
              <Trans>Pause consideration</Trans>
            </NativeSelectOption>
            <NativeSelectOption value="pass">
              <Trans>Stop considering</Trans>
            </NativeSelectOption>
            <NativeSelectOption value="resume">
              <Trans>Resume consideration</Trans>
            </NativeSelectOption>
          </NativeSelect>
          <Textarea
            className="text-base md:text-base"
            aria-label={t`Reason`}
            placeholder={t`Reason`}
            required={reasonRequired}
            value={reason}
            onChange={(event) => {
              edited();
              setReason(event.target.value);
            }}
          />
          <Button
            size="sm"
            type="submit"
            disabled={
              disabled ||
              pending ||
              recipientUnavailable ||
              !choice ||
              (reasonRequired && !reason.trim())
            }
          >
            {pending ? <Trans>Sending…</Trans> : <Trans>Send feedback</Trans>}
          </Button>
          {failed ? (
            <p role="alert">
              <Trans>Could not confirm feedback. Try again.</Trans>
            </p>
          ) : null}
        </form>
      ) : null}
      {sent ? (
        <p role="status" className="text-sm text-muted-foreground">
          <Trans>Feedback sent</Trans>
        </p>
      ) : null}
    </div>
  );
}

export function FeedbackHistory({
  roleId,
  candidateKey,
  refreshSignal,
  onAccessError,
  showEmpty = false,
  collapsed = false,
  readCache,
  readCacheScope,
}: {
  roleId: string;
  candidateKey?: string;
  refreshSignal?: number;
  onAccessError: (error: unknown) => void;
  showEmpty?: boolean;
  collapsed?: boolean;
  readCache?: RecruitingReadCache;
  readCacheScope?: string;
}) {
  const cacheKey = readCacheScope
    ? `${readCacheScope}:feedback:${JSON.stringify([roleId, candidateKey])}`
    : undefined;
  type FeedbackPage = Awaited<ReturnType<typeof rpc.recruiting.listFeedback>>;
  const [retry, setRetry] = useState(0);
  const identity = JSON.stringify([roleId, candidateKey ?? null, retry]);
  // The first page is the shared keyed read: a live refresh revalidates it in place.
  const first = useKeyedRead<FeedbackPage>(
    `feedback:${identity}`,
    () =>
      rpc.recruiting.listFeedback({
        roleId,
        ...(candidateKey ? { candidateKey } : {}),
        limit: 20,
      }),
    cacheKey ? { cache: readCache, key: cacheKey } : {},
    refreshSignal,
  );
  const firstError = first.failed ? first.error : undefined;
  useEffect(() => {
    if (firstError) onAccessError(firstError);
  }, [firstError]);
  // Older pages are appended on request; they belong to the list they were asked from.
  const [older, setOlder] = useState<{
    identity: string;
    records: RecruitingFeedbackRecord[];
    cursor: string | null;
    pending?: boolean;
    failed?: boolean;
  }>();
  const more = older?.identity === identity ? older : undefined;
  const generation = useRef(0);
  const readOlder = async (before: string) => {
    const current = ++generation.current;
    setOlder({ identity, records: more?.records ?? [], cursor: before, pending: true });
    try {
      const result = await rpc.recruiting.listFeedback({
        roleId,
        ...(candidateKey ? { candidateKey } : {}),
        limit: 20,
        before,
      });
      if (current !== generation.current) return;
      setOlder({
        identity,
        records: [...(more?.records ?? []), ...result.feedback],
        cursor: result.nextCursor,
      });
    } catch (error) {
      if (current !== generation.current) return;
      onAccessError(error);
      setOlder({ identity, records: more?.records ?? [], cursor: before, failed: true });
    }
  };
  const shownIds = new Set(first.data?.feedback.map((record) => record.id));
  const records = [
    ...(first.data?.feedback ?? []),
    ...(more?.records ?? []).filter((record) => !shownIds.has(record.id)),
  ];
  const cursor = more ? more.cursor : (first.data?.nextCursor ?? null);
  const failed = first.failed || Boolean(more?.failed);
  const pending = first.loading || Boolean(more?.pending);
  const read = (before?: string) =>
    first.failed || !before ? setRetry((value) => value + 1) : void readOlder(before);
  if (!records.length && !failed && !showEmpty) return null;
  const Container = collapsed ? "details" : "section";
  const Heading = collapsed ? "summary" : "h4";
  return (
    <Container className="hire-candidate-feedback-history space-y-2">
      <Heading className={collapsed ? "cursor-pointer font-medium" : "font-medium"}>
        <Trans>Feedback history</Trans>
      </Heading>
      {candidateKey ? null : <SearchQuality roleId={roleId} refreshSignal={refreshSignal} />}
      {showEmpty && !records.length && !failed ? (
        <p role={pending ? "status" : undefined} className="text-sm text-muted-foreground">
          {pending ? <Trans>Loading…</Trans> : <Trans>No saved feedback yet.</Trans>}
        </p>
      ) : null}
      {records.map((record) => (
        <div key={record.id} className="space-y-1 border-l pl-3">
          <p className="text-sm text-muted-foreground">
            {(record.choice ?? recordFit(record)) === "good_example" ? (
              <Trans>Good example</Trans>
            ) : (record.choice ?? recordFit(record)) === "not_fit" ? (
              <Trans>Not a fit</Trans>
            ) : record.choice === "skip" ? (
              <Trans>Skip for now</Trans>
            ) : record.choice === "hold" ? (
              <Trans>Pause consideration</Trans>
            ) : record.choice === "pass" ? (
              <Trans>Stop considering</Trans>
            ) : record.choice === "resume" ? (
              <Trans>Resume consideration</Trans>
            ) : null}
            {record.choice || recordFit(record) ? " · " : null}
            <time dateTime={record.createdAt}>{new Date(record.createdAt).toLocaleString()}</time> ·{" "}
            <Trans>Role version {record.feedback.expectedRoleRevision}</Trans>
          </p>
          <p className="whitespace-pre-wrap break-words text-sm">
            {record.source.quote ?? record.feedback.intent.quote}
          </p>
        </div>
      ))}
      {failed ? (
        <p role="alert">
          <Trans>Could not load feedback</Trans>
        </p>
      ) : null}
      {cursor || failed ? (
        <Button
          size="sm"
          variant="outline"
          disabled={pending}
          onClick={() => read(cursor ?? undefined)}
        >
          {failed ? <Trans>Retry</Trans> : <Trans>More</Trans>}
        </Button>
      ) : null}
    </Container>
  );
}

/** A good example or not a fit the agent saved from the recruiter's words in chat. */
function recordFit(record: RecruitingFeedbackRecord) {
  return record.feedback.target === "candidate" ? record.feedback.fit : undefined;
}

/** How the recruiter judged each calibration round, so they can see the search getting closer. */
function SearchQuality({ roleId, refreshSignal }: { roleId: string; refreshSignal?: number }) {
  const quality = useKeyedRead<RecruitingSearchQualityOutput>(
    `search-quality:${roleId}`,
    () => rpc.recruiting.searchQuality({ roleId }),
    {},
    refreshSignal,
  ).data;
  const rounds = quality?.rounds.filter((round) => round.goodExample || round.notFit) ?? [];
  if (!rounds.length) return null;
  return (
    <ul className="space-y-1 text-sm">
      {rounds.map((round) => (
        <li key={round.round}>
          <Trans>
            Round {round.round} · {round.goodExample} good examples · {round.notFit} not a fit
          </Trans>
        </li>
      ))}
    </ul>
  );
}
