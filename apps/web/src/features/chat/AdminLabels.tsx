import { Trans, useLingui } from "@lingui/react/macro";
import type {
  AdminLabelGrade,
  AdminLabelOverview,
  AdminLabelPerson,
  AdminLabelSet,
} from "@rakazo/contracts";
import { Badge, Button, Input, Textarea } from "@rakazo/ui-web";
import { ExternalLink } from "lucide-react";
import { useEffect, useState } from "react";
import { rpc } from "../../shared/rpc";

/**
 * Blind labelling of staff test roles (admin view). The server returns profiles only, in this
 * labeller's own order; the search's grade, score and rank never reach this page.
 */
type Load<T> = { state: "loading" | "failed" | "forbidden" } | { state: "ready"; value: T };

function useLoad<T>(load: () => Promise<T>, key: string) {
  const [result, setResult] = useState<Load<T>>({ state: "loading" });
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let active = true;
    setResult({ state: "loading" });
    load().then(
      (value) => active && setResult({ state: "ready", value }),
      (error: { code?: string }) =>
        active && setResult({ state: error?.code === "FORBIDDEN" ? "forbidden" : "failed" }),
    );
    return () => {
      active = false;
    };
  }, [key, attempt]);
  return { result, retry: () => setAttempt((value) => value + 1) };
}

function Status({
  state,
  retry,
}: {
  state: "loading" | "failed" | "forbidden";
  retry: () => void;
}) {
  if (state === "forbidden")
    return (
      <p role="alert" className="text-sm text-muted-foreground">
        <Trans>Only WeKruit staff can open this view</Trans>
      </p>
    );
  if (state === "failed")
    return (
      <div className="flex items-center justify-between gap-4" role="alert">
        <p className="text-sm text-destructive">
          <Trans>Could not load</Trans>
        </p>
        <Button variant="outline" size="sm" onClick={retry}>
          <Trans>Retry</Trans>
        </Button>
      </div>
    );
  return (
    <p role="status" className="text-sm text-muted-foreground">
      <Trans>Loading…</Trans>
    </p>
  );
}

export function LabelSets({ onOpen }: { onOpen: (setId: string) => void }) {
  const { result, retry } = useLoad<AdminLabelOverview>(
    () => rpc.admin.labelOverview({}),
    "overview",
  );
  const [freezing, setFreezing] = useState<string | null>(null);
  if (result.state !== "ready") return <Status state={result.state} retry={retry} />;
  const { sets, roles } = result.value;
  async function freeze(roleId: string) {
    setFreezing(roleId);
    try {
      const set = await rpc.admin.freezeLabelSet({ roleId });
      onOpen(set.id);
    } catch {
      setFreezing(null);
      retry();
    }
  }
  return (
    <div className="space-y-6">
      <ul>
        {sets.map((set) => (
          <li
            key={set.id}
            className="flex items-center gap-2 border-t border-border py-3 text-[13px]"
          >
            <button
              type="button"
              className="min-w-0 flex-1 truncate text-start text-foreground hover:underline"
              onClick={() => onOpen(set.id)}
            >
              {set.title}
            </button>
            <Badge variant="secondary" className="tabular-nums">
              {set.labelled}/{set.people}
            </Badge>
          </li>
        ))}
      </ul>
      {roles.length ? (
        <section className="space-y-1">
          <h2 className="text-sm font-medium">
            <Trans>Test roles</Trans>
          </h2>
          <ul>
            {roles.map((role) => (
              <li
                key={role.roleId}
                className="flex items-center gap-2 border-t border-border py-3 text-[13px]"
              >
                <span className="min-w-0 flex-1 truncate">{role.title}</span>
                <span className="text-muted-foreground tabular-nums">{role.people}</span>
                <Button
                  variant="outline"
                  size="sm"
                  disabled={freezing !== null}
                  onClick={() => freeze(role.roleId)}
                >
                  <Trans>Label</Trans>
                </Button>
              </li>
            ))}
          </ul>
        </section>
      ) : null}
    </div>
  );
}

function Profile({ person }: { person: AdminLabelPerson }) {
  return (
    <div className="space-y-3 text-[13px]">
      <div className="flex items-start gap-2">
        <div className="min-w-0 flex-1">
          <p className="font-medium text-foreground">{person.name}</p>
          <p className="text-muted-foreground">
            {[person.headline, person.location].filter(Boolean).join(" · ")}
          </p>
        </div>
        {person.linkedinUrl ? (
          <a
            href={person.linkedinUrl}
            target="_blank"
            rel="noreferrer"
            aria-label="LinkedIn"
            className="shrink-0 text-muted-foreground hover:text-foreground"
          >
            <ExternalLink className="size-3.5" strokeWidth={1.75} />
          </a>
        ) : null}
      </div>
      {person.summary ? <p className="whitespace-pre-line">{person.summary}</p> : null}
      {person.experience.map((job, index) => (
        <div key={index} className="space-y-0.5">
          <p className="text-foreground">
            {[job.title, job.company].filter(Boolean).join(" · ")}
            {job.dates ? <span className="text-muted-foreground"> · {job.dates}</span> : null}
          </p>
          {job.description ? (
            <p className="whitespace-pre-line text-muted-foreground">{job.description}</p>
          ) : null}
        </div>
      ))}
      {person.education.length ? (
        <p className="text-muted-foreground">
          {person.education
            .map((school) => [school.school, school.degree].filter(Boolean).join(", "))
            .join(" · ")}
        </p>
      ) : null}
      {person.skills.length ? (
        <p className="text-xs text-muted-foreground">{person.skills.join(" · ")}</p>
      ) : null}
    </div>
  );
}

export function LabelSetView({ setId }: { setId: string }) {
  const { t } = useLingui();
  const { result, retry } = useLoad<AdminLabelSet>(() => rpc.admin.labelSet({ setId }), setId);
  const [people, setPeople] = useState<AdminLabelPerson[]>([]);
  const [index, setIndex] = useState(0);
  const [grade, setGrade] = useState<AdminLabelGrade | null>(null);
  const [reason, setReason] = useState("");
  const [changeMind, setChangeMind] = useState("");
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    if (result.state !== "ready") return;
    setPeople(result.value.people);
    const next = result.value.people.findIndex((person) => !person.label);
    setIndex(next === -1 ? 0 : next);
  }, [result]);
  const person = people[index];
  useEffect(() => {
    setGrade(person?.label?.grade ?? null);
    setReason(person?.label?.reason ?? "");
    setChangeMind(person?.label?.changeMind ?? "");
    setFailed(false);
  }, [person?.candidateKey]);
  if (result.state !== "ready") return <Status state={result.state} retry={retry} />;
  const set = result.value;
  const labelled = people.filter((entry) => entry.label).length;
  const grades: { grade: AdminLabelGrade; name: string }[] = [
    { grade: "A", name: t`Contact first` },
    { grade: "B", name: t`Worth exploring` },
    { grade: "C", name: t`Verify a key fact first` },
    { grade: "D", name: t`Not for this role` },
  ];
  async function save() {
    if (!person || !grade || !reason.trim()) return;
    setSaving(true);
    setFailed(false);
    try {
      await rpc.admin.saveLabel({
        setId,
        candidateKey: person.candidateKey,
        grade,
        reason: reason.trim(),
        ...(changeMind.trim() ? { changeMind: changeMind.trim() } : {}),
      });
      const label = { grade, reason: reason.trim(), changeMind: changeMind.trim() || null };
      const updated = people.map((entry) =>
        entry.candidateKey === person.candidateKey ? { ...entry, label } : entry,
      );
      setPeople(updated);
      const next = updated.findIndex((entry, position) => position > index && !entry.label);
      if (next !== -1) setIndex(next);
      else if (index < updated.length - 1) setIndex(index + 1);
    } catch {
      setFailed(true);
    } finally {
      setSaving(false);
    }
  }
  return (
    <div className="space-y-4">
      <section className="space-y-1 text-[13px]">
        <h2 className="text-sm font-medium">{set.title}</h2>
        <ul className="list-disc ps-5">
          {set.requirements.map((requirement, position) => (
            <li key={position}>
              {requirement.hard ? <Trans>Must:</Trans> : <Trans>Nice:</Trans>} {requirement.text}
            </li>
          ))}
          {set.preferences.map((preference, position) => (
            <li key={`p${position}`} className="text-muted-foreground">
              {preference}
            </li>
          ))}
        </ul>
      </section>
      <div className="flex items-center gap-2 text-[13px]">
        <Button
          variant="outline"
          size="sm"
          disabled={index === 0}
          onClick={() => setIndex(index - 1)}
        >
          <Trans>Previous</Trans>
        </Button>
        <span className="flex-1 text-center tabular-nums text-muted-foreground">
          {index + 1}/{people.length} · <Trans>{labelled} labelled</Trans>
        </span>
        <Button
          variant="outline"
          size="sm"
          disabled={index >= people.length - 1}
          onClick={() => setIndex(index + 1)}
        >
          <Trans>Next</Trans>
        </Button>
      </div>
      {person ? (
        <article className="space-y-4 rounded-lg border border-border p-4">
          <Profile person={person} />
          <form
            className="space-y-2"
            onSubmit={(event) => {
              event.preventDefault();
              void save();
            }}
          >
            <div
              className="grid grid-cols-2 gap-2 md:grid-cols-4"
              role="radiogroup"
              aria-label={t`Label`}
            >
              {grades.map((option) => (
                <Button
                  key={option.grade}
                  type="button"
                  role="radio"
                  aria-checked={grade === option.grade}
                  variant={grade === option.grade ? "default" : "outline"}
                  size="sm"
                  onClick={() => setGrade(option.grade)}
                >
                  {option.grade} · {option.name}
                </Button>
              ))}
            </div>
            <Textarea
              className="text-base md:text-base"
              aria-label={t`Reason`}
              placeholder={t`Reason`}
              required
              value={reason}
              onChange={(event) => setReason(event.target.value)}
            />
            <Input
              aria-label={t`What fact would change your mind`}
              placeholder={t`What fact would change your mind`}
              value={changeMind}
              onChange={(event) => setChangeMind(event.target.value)}
            />
            <Button type="submit" size="sm" disabled={saving || !grade || !reason.trim()}>
              {saving ? <Trans>Saving…</Trans> : <Trans>Save and next</Trans>}
            </Button>
            {failed ? (
              <p role="alert" className="text-sm text-destructive">
                <Trans>Could not save. Try again.</Trans>
              </p>
            ) : null}
          </form>
        </article>
      ) : null}
    </div>
  );
}
