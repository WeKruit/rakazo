import { Trans, useLingui } from "@lingui/react/macro";
import type { RecruitingCalibrationRound } from "@rakazo/contracts";
import { Button, Dialog, DialogContent, DialogTitle, Input } from "@rakazo/ui-web";
import { useState } from "react";
import { rpc } from "../../lib/rpc";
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
  const [index, setIndex] = useState(0);
  const [draft, setDraft] = useState<ReviewDraft>({});
  const [pending, setPending] = useState(false);
  const [failed, setFailed] = useState(false);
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
  const person = people[Math.min(index, people.length - 1)];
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
  const setMark = (mark: ReviewMark) => {
    setDraft((current) => ({
      ...current,
      [person.candidateKey]: { ...current[person.candidateKey], mark },
    }));
    if (index < people.length - 1) setIndex(index + 1);
  };
  async function finish(action: () => Promise<boolean>) {
    setPending(true);
    setFailed(false);
    try {
      if (await action()) onOpenChange(false);
      else setFailed(true);
    } catch {
      setFailed(true);
    } finally {
      setPending(false);
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="flex h-[min(92vh,900px)] w-[min(96vw,1200px)] max-w-none flex-col gap-0 p-0 sm:max-w-none">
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
              onClick={() => void finish(onSkipAll)}
            >
              <Trans>Skip all</Trans>
            </Button>
            <Button
              size="sm"
              disabled={pending || reviewed < people.length}
              onClick={() => void finish(() => onSend(draft, people))}
            >
              <Trans>Send feedback, find the rest</Trans>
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
                      aria-current={i === index ? "true" : undefined}
                      onClick={() => setIndex(i)}
                      className="flex w-full items-center gap-2 rounded-md px-2 py-2 text-start text-sm hover:bg-muted aria-[current]:bg-muted"
                    >
                      <span className="w-5 text-xs text-muted-foreground">{i + 1}</span>
                      <span className="min-w-0 flex-1 truncate">{p.name ?? t`Unnamed candidate`}</span>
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
                        <a key="li" className="underline" href={person.linkedinUrl} target="_blank" rel="noreferrer">
                          LinkedIn
                        </a>
                      ) : null,
                      groupId ? (
                        <a key="full" className="underline" href={roleCandidateProfilePath(groupId, person.candidateKey)}>
                          <Trans>Full profile</Trans>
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
                        <EducationTimeline fields={profile.sections.education} Sources={NoSources} />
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
              <div className="flex flex-wrap items-center gap-2">
                <Button
                  variant={entry.mark === "good" ? "default" : "outline"}
                  aria-pressed={entry.mark === "good"}
                  onClick={() => setMark("good")}
                >
                  <Trans>Good fit</Trans>
                </Button>
                <Button
                  variant={entry.mark === "not_fit" ? "default" : "outline"}
                  aria-pressed={entry.mark === "not_fit"}
                  onClick={() => setMark("not_fit")}
                >
                  <Trans>Not a fit</Trans>
                </Button>
                <Button
                  variant="ghost"
                  aria-pressed={entry.mark === "skip"}
                  onClick={() => setMark("skip")}
                >
                  <Trans>Skip this</Trans>
                </Button>
                <span className="flex-1" />
                <Button
                  variant="outline"
                  disabled={index >= people.length - 1}
                  onClick={() => setIndex(index + 1)}
                >
                  <Trans>Next person</Trans>
                </Button>
              </div>
              {entry.mark === "good" || entry.mark === "not_fit" ? (
                <Input
                  className="text-base md:text-sm"
                  aria-label={t`Why: ${name}`}
                  placeholder={t`Why (optional)`}
                  value={entry.reason ?? ""}
                  onChange={(event) =>
                    setDraft((current) => ({
                      ...current,
                      [person.candidateKey]: { ...entry, reason: event.target.value },
                    }))
                  }
                />
              ) : null}
            </footer>
          </section>
        </div>
      </DialogContent>
    </Dialog>
  );
}
