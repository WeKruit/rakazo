import { Trans, useLingui } from "@lingui/react/macro";
import type { RecruitingCalibrationRound } from "@rakazo/contracts";
import { Button, Dialog, DialogContent, DialogTitle, Input, Kbd } from "@rakazo/ui-web";
import type { KeyboardEvent } from "react";
import { useRef, useState } from "react";
import { useStoredDraft } from "../../shared/composer-draft";
import { rpc } from "../../shared/rpc";
import { isApplePlatform } from "../chat/command-palette";
import { directoryProfile, Fit } from "./CandidateDirectory";
import { PersonAvatar } from "./ProfileImage";
import { CurrentPosition, EducationTimeline, ExperienceTimeline } from "./ProfileTimeline";
import { roleCandidateProfilePath } from "./roleCandidates";
import { useKeyedRead } from "./shared";

export type ReviewMark = "good" | "not_fit" | "skip";
export type ReviewDraft = Record<string, { mark?: ReviewMark; reason?: string }>;
export type ReviewPerson = Pick<
  RecruitingCalibrationRound["candidates"][number],
  "candidateKey" | "name" | "title" | "company" | "location" | "linkedinUrl"
>;

const NoSources = () => null;

/** The recruiter's review as one message to the role, in the shape the round list already sends. */
export function reviewFeedbackText(
  people: readonly ReviewPerson[],
  draft: ReviewDraft,
  labels: { heading: string; unnamed: string },
): string {
  const lines = people.flatMap((candidate) => {
    const entry = draft[candidate.candidateKey];
    if (!entry?.mark || entry.mark === "skip") return [];
    const name = candidate.name ?? candidate.linkedinUrl ?? labels.unnamed;
    const mark = entry.mark === "good" ? "👍" : "👎";
    const link = candidate.linkedinUrl ? ` (${candidate.linkedinUrl})` : "";
    const reason = entry.reason?.trim();
    return [`${mark} ${name}${link}${reason ? `: ${reason}` : ""}`];
  });
  return [labels.heading, ...lines].join("\n");
}

/**
 * The first ten, one person at a time: their profile, the search's grade and evidence for each
 * requirement, and the recruiter's mark. The role's search waits until every person is marked or
 * skipped, or the recruiter skips the rest; sending accepts the round.
 */
export function FirstTenReview({
  round,
  roleId,
  groupId,
  open,
  onOpenChange,
  onSend,
  onSkipAll,
}: {
  round: RecruitingCalibrationRound;
  roleId: string;
  groupId?: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onSend: (draft: ReviewDraft, people: readonly ReviewPerson[]) => Promise<boolean>;
  onSkipAll: () => Promise<boolean>;
}) {
  const { t } = useLingui();
  // Marks, reasons and the current person survive a reload or a closed dialog until the review
  // is sent or skipped; keyed by role and round, so a later round never inherits them.
  const [stored, setStored] = useStoredDraft<{ index: number; marks: ReviewDraft }>(
    `review:${roleId}:${round.round}`,
    { index: 0, marks: {} },
  );
  const latest = useRef(stored);
  latest.current = stored;
  const keep = (next: { index: number; marks: ReviewDraft }) => {
    latest.current = next;
    setStored(next);
  };
  const index = stored.index;
  const draft = stored.marks;
  const setIndex = (value: number) => keep({ ...latest.current, index: value });
  const setDraft = (change: (marks: ReviewDraft) => ReviewDraft) =>
    keep({ ...latest.current, marks: change(latest.current.marks) });
  const [pending, setPending] = useState(false);
  const [failed, setFailed] = useState(false);
  const reasonInput = useRef<HTMLInputElement>(null);
  const read = useKeyedRead(
    open ? JSON.stringify(["firstTenReview", roleId, round.round]) : null,
    () => rpc.recruiting.listCandidates({ roleId, shownInChat: true, limit: 50 }),
  );
  // The first ten can span several rounds (a quick search's few, then the deep search's): the
  // review covers everyone shown so far, with this round's people while the list loads.
  const shown: ReviewPerson[] = read.data?.items ?? [];
  const people: ReviewPerson[] = [
    ...shown,
    ...round.candidates.filter((c) => !shown.some((item) => item.candidateKey === c.candidateKey)),
  ];
  const position = Math.min(index, people.length - 1);
  const person = people[position];
  if (!person) return null;
  const saved = read.data?.items.find((item) => item.candidateKey === person.candidateKey);
  const profile = saved
    ? directoryProfile({
        sourced: saved,
        crm: null,
        roleRanking: undefined,
        linkedinUrl: saved.linkedinUrl,
      })
    : null;
  const reviewed = people.filter((p) => draft[p.candidateKey]?.mark).length;
  const entry = draft[person.candidateKey] ?? {};
  const name = person.name ?? t`Unnamed candidate`;
  const profilePath = groupId ? roleCandidateProfilePath(groupId, person.candidateKey) : null;
  const canSend = !pending && reviewed === people.length;
  const setMark = (mark: ReviewMark) => {
    setDraft((marks) => ({
      ...marks,
      [person.candidateKey]: { ...marks[person.candidateKey], mark },
    }));
    if (position < people.length - 1) setIndex(position + 1);
  };
  // Single-key shortcuts while the profile has focus (Superhuman/Linear style); typing a reason
  // keeps every key, and Enter there returns to the shortcuts.
  const shortcut = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.defaultPrevented || event.altKey) return;
    const send = (event.metaKey || event.ctrlKey) && event.key === "Enter";
    if (event.target === reasonInput.current && !send) {
      if (event.key !== "Enter") return;
      event.preventDefault();
      event.currentTarget.focus();
      return;
    }
    if (send) {
      event.preventDefault();
      if (canSend) void finish(() => onSend(draft, people));
      return;
    }
    if (event.metaKey || event.ctrlKey) return;
    if (
      event.target instanceof HTMLElement &&
      event.target.closest("input, textarea, select, [contenteditable='true']")
    )
      return;
    const actions: Record<string, () => void> = {
      j: () => setIndex(Math.min(people.length - 1, position + 1)),
      arrowright: () => setIndex(Math.min(people.length - 1, position + 1)),
      k: () => setIndex(Math.max(0, position - 1)),
      arrowleft: () => setIndex(Math.max(0, position - 1)),
      g: () => setMark("good"),
      n: () => setMark("not_fit"),
      s: () => setMark("skip"),
      r: () => reasonInput.current?.focus(),
      o: () => {
        const url = profilePath ?? person.linkedinUrl;
        if (url) window.open(url, "_blank", "noopener");
      },
    };
    const action = actions[event.key.toLowerCase()];
    if (!action) return;
    event.preventDefault();
    action();
  };
  async function finish(action: () => Promise<boolean>) {
    setPending(true);
    setFailed(false);
    try {
      if (await action()) {
        setStored(undefined);
        onOpenChange(false);
      } else setFailed(true);
    } catch {
      setFailed(true);
    } finally {
      setPending(false);
    }
  }

  return (
    <Dialog
      open={open}
      onOpenChange={(next, details) => {
        // Escape while typing a reason leaves the field, not the review.
        if (details.reason === "escape-key" && details.event.target === reasonInput.current) {
          details.cancel();
          reasonInput.current?.closest<HTMLElement>('[role="dialog"]')?.focus();
          return;
        }
        onOpenChange(next);
      }}
    >
      <DialogContent
        onKeyDown={shortcut}
        className="flex h-[min(92vh,900px)] w-[min(96vw,1200px)] max-w-none flex-col gap-0 p-0 sm:max-w-none"
      >
        <header className="flex flex-wrap items-center justify-between gap-3 border-b border-border py-3 pr-14 pl-5">
          <DialogTitle className="text-base font-medium">
            <Trans>Review the first {people.length}</Trans>
          </DialogTitle>
          <div className="flex flex-wrap items-center gap-3 text-sm">
            <span className="text-muted-foreground">
              <Trans>
                {reviewed} of {people.length} reviewed
              </Trans>
            </span>
            <Button
              variant="ghost"
              size="sm"
              disabled={pending}
              onClick={() => finish(onSkipAll)}
            >
              <Trans>Skip all</Trans>
            </Button>
            <Button
              size="sm"
              disabled={!canSend}
              aria-keyshortcuts="Meta+Enter Control+Enter"
              onClick={() => finish(() => onSend(draft, people))}
            >
              <Trans>Send feedback, find the rest</Trans>
              <Kbd className="bg-primary-foreground/20 text-primary-foreground">
                {isApplePlatform() ? "⌘" : "Ctrl"} ↵
              </Kbd>
            </Button>
          </div>
        </header>
        {failed ? (
          <p role="alert" className="px-5 pt-2 text-sm text-destructive">
            <Trans>Could not send. Try again.</Trans>
          </p>
        ) : null}
        <div className="flex min-h-0 flex-1">
          <nav
            aria-label={t`People to review`}
            className="hidden w-60 shrink-0 overflow-y-auto border-e border-border p-2 sm:block"
          >
            <ol className="space-y-1">
              {people.map((p, i) => {
                const mark = draft[p.candidateKey]?.mark;
                return (
                  <li key={p.candidateKey}>
                    <button
                      type="button"
                      aria-current={i === position ? "true" : undefined}
                      onClick={() => setIndex(i)}
                      className="flex w-full items-center gap-2 rounded-md px-2 py-2 text-start text-sm hover:bg-muted aria-[current]:bg-muted"
                    >
                      <span className="w-5 text-xs text-muted-foreground">{i + 1}</span>
                      <span className="min-w-0 flex-1 truncate">
                        {p.name ?? t`Unnamed candidate`}
                      </span>
                      <span className="text-xs text-muted-foreground">
                        {mark === "good" ? (
                          <Trans>Good fit</Trans>
                        ) : mark === "not_fit" ? (
                          <Trans>Not a fit</Trans>
                        ) : mark === "skip" ? (
                          <Trans>Skipped</Trans>
                        ) : null}
                      </span>
                    </button>
                  </li>
                );
              })}
            </ol>
          </nav>
          <section className="flex min-w-0 flex-1 flex-col">
            <div className="min-h-0 flex-1 space-y-5 overflow-y-auto px-6 py-5">
              <div className="flex items-start gap-4">
                <PersonAvatar name={name} src={profile?.assets.photo} />
                <div className="min-w-0 flex-1">
                  <h2 className="text-lg font-semibold">{name}</h2>
                  <p className="text-sm text-muted-foreground">
                    {[person.title, person.company].filter(Boolean).join(" · ")}
                  </p>
                  <p className="text-xs text-muted-foreground">
                    {[
                      person.location,
                      person.linkedinUrl ? (
                        <a
                          key="li"
                          className="underline"
                          href={person.linkedinUrl}
                          target="_blank"
                          rel="noreferrer"
                        >
                          LinkedIn
                        </a>
                      ) : null,
                      profilePath ? (
                        // A new tab keeps the unsent review open.
                        <a
                          key="full"
                          className="underline"
                          href={profilePath}
                          target="_blank"
                          rel="noreferrer"
                          aria-keyshortcuts="O"
                        >
                          <Trans>Full profile</Trans> <Kbd>O</Kbd>
                        </a>
                      ) : null,
                    ]
                      .filter(Boolean)
                      .map((part, i) => (
                        <span key={i}>
                          {i ? " · " : ""}
                          {part}
                        </span>
                      ))}
                  </p>
                </div>
              </div>
              {profile ? (
                <div className="grid gap-6 md:grid-cols-2">
                  <div className="space-y-2 text-sm">
                    <h3 className="font-medium">
                      <Trans>How they match</Trans>
                    </h3>
                    <Fit ranking={profile.ranking} sections={profile.sections} expandEvidence />
                  </div>
                  <div className="space-y-4 text-sm">
                    <div className="space-y-2">
                      <h3 className="font-medium">
                        <Trans>Experience</Trans>
                      </h3>
                      {profile.sections.experience.length ? (
                        <ExperienceTimeline
                          fields={profile.sections.experience}
                          Sources={NoSources}
                          asset={profile.assets.company}
                          link={profile.assets.companyLink}
                        />
                      ) : (
                        <CurrentPosition
                          title={person.title}
                          company={person.company}
                          Sources={NoSources}
                          asset={profile.assets.company}
                          link={profile.assets.companyLink}
                        />
                      )}
                    </div>
                    {profile.sections.education.length ? (
                      <div className="space-y-2">
                        <h3 className="font-medium">
                          <Trans>Education</Trans>
                        </h3>
                        <EducationTimeline
                          fields={profile.sections.education}
                          Sources={NoSources}
                        />
                      </div>
                    ) : null}
                  </div>
                </div>
              ) : read.loading ? (
                <p className="text-sm text-muted-foreground">
                  <Trans>Loading profile…</Trans>
                </p>
              ) : null}
            </div>
            <footer className="space-y-3 border-t border-border px-6 py-4">
              <div className="relative">
                <Input
                  ref={reasonInput}
                  aria-keyshortcuts="R"
                  className="pe-10 text-base md:text-sm"
                  aria-label={t`Why: ${name}`}
                  placeholder={t`Why (optional)`}
                  value={entry.reason ?? ""}
                  onChange={(event) =>
                    setDraft((marks) => ({
                      ...marks,
                      [person.candidateKey]: { ...entry, reason: event.target.value },
                    }))
                  }
                />
                <Kbd className="absolute end-2 top-1/2 -translate-y-1/2">R</Kbd>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <Button
                  variant={entry.mark === "good" ? "default" : "outline"}
                  aria-pressed={entry.mark === "good"}
                  aria-keyshortcuts="G"
                  onClick={() => setMark("good")}
                >
                  <Trans>Good fit</Trans>
                  <Kbd>G</Kbd>
                </Button>
                <Button
                  variant={entry.mark === "not_fit" ? "default" : "outline"}
                  aria-pressed={entry.mark === "not_fit"}
                  aria-keyshortcuts="N"
                  onClick={() => setMark("not_fit")}
                >
                  <Trans>Not a fit</Trans>
                  <Kbd>N</Kbd>
                </Button>
                <Button
                  variant="ghost"
                  aria-pressed={entry.mark === "skip"}
                  aria-keyshortcuts="S"
                  onClick={() => setMark("skip")}
                >
                  <Trans>Skip this</Trans>
                  <Kbd>S</Kbd>
                </Button>
                <span className="flex-1" />
                <Button
                  variant="ghost"
                  aria-label={t`Previous person`}
                  aria-keyshortcuts="K ArrowLeft"
                  disabled={position === 0}
                  onClick={() => setIndex(position - 1)}
                >
                  <Kbd>K</Kbd>
                </Button>
                <Button
                  variant="outline"
                  aria-keyshortcuts="J ArrowRight"
                  disabled={position >= people.length - 1}
                  onClick={() => setIndex(position + 1)}
                >
                  <Trans>Next person</Trans>
                  <Kbd>J</Kbd>
                </Button>
              </div>
            </footer>
          </section>
        </div>
      </DialogContent>
    </Dialog>
  );
}
