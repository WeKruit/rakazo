import { Trans, useLingui } from "@lingui/react/macro";
import { ORPCError } from "@orpc/client";
import type { RecruitingRoleIdeals, RecruitingRoleRevision } from "@rakazo/contracts";
import { EMPTY_RECRUITING_ROLE_IDEALS, RecruitingRoleIdealsSchema } from "@rakazo/contracts";
import { Badge, Button, Input, NativeSelect, NativeSelectOption } from "@rakazo/ui-web";
import { X } from "lucide-react";
import { useState } from "react";
import { rpc } from "../../shared/rpc";
import { OrgBadge } from "./OrgBadge";
import { PersonAvatar } from "./ProfileImage";
import { useKeyedRead } from "./shared";

type Kind = "people" | "companies" | "industries" | "backgrounds";

type IdealProfile = Awaited<
  ReturnType<typeof rpc.recruiting.idealProfiles>
>["people"][number]["profile"];

/** The saved profile of each ideal person, read again whenever the role's version changes. */
function useIdealProfiles(threadId: string, revision: number, people: number) {
  const read = useKeyedRead(
    people ? JSON.stringify(["ideal-profiles", threadId, revision]) : null,
    (signal) => rpc.recruiting.idealProfiles({ threadId }, { signal }),
  );
  return new Map<string, IdealProfile>(
    (read.data?.people ?? []).map((person) => [person.linkedinUrl, person.profile]),
  );
}

/** The role's saved ideals, or none for a version saved before ideals existed. */
export function roleIdeals(revision: Pick<RecruitingRoleRevision, "ideals">): RecruitingRoleIdeals {
  return (
    RecruitingRoleIdealsSchema.safeParse(revision.ideals ?? {}).data ?? EMPTY_RECRUITING_ROLE_IDEALS
  );
}

/**
 * The recruiter's ideal people, companies, industries and described backgrounds for a role:
 * preferences that guide the
 * search, never requirements. Edits save through the same role update the role agent uses.
 */
export function RoleIdeals({
  threadId,
  roleId,
  revision,
  onSaved,
}: {
  threadId: string;
  roleId: string;
  revision: Pick<RecruitingRoleRevision, "revision" | "ideals">;
  onSaved: () => void;
}) {
  const { t } = useLingui();
  const ideals = roleIdeals(revision);
  const profiles = useIdealProfiles(threadId, revision.revision, ideals.people.length);
  const [kind, setKind] = useState<Kind>("people");
  const [text, setText] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function save(next: RecruitingRoleIdeals) {
    setSaving(true);
    setError(null);
    try {
      await rpc.recruiting.editIdeals({
        threadId,
        roleId,
        expectedRevision: revision.revision,
        ideals: next,
      });
      setText("");
      onSaved();
    } catch (err) {
      const changed = err instanceof ORPCError && err.code === "CONFLICT";
      setError(
        changed
          ? t`This role changed meanwhile. Refresh and try again.`
          : t`Could not save. Try again.`,
      );
      if (changed) onSaved();
    } finally {
      setSaving(false);
    }
  }

  function add() {
    const value = text.trim();
    if (!value) return;
    if (kind === "people") {
      let url: URL;
      try {
        url = new URL(value);
      } catch {
        setError(t`Paste the person's profile link.`);
        return;
      }
      void save({
        ...ideals,
        people: ideals.people.some((person) => person.linkedinUrl === url.href)
          ? ideals.people
          : [...ideals.people, { linkedinUrl: url.href, name: null, reasons: [] }],
      });
    } else if (!ideals[kind].includes(value))
      void save({ ...ideals, [kind]: [...ideals[kind], value] });
  }

  const remove = (list: Kind, key: string) =>
    void save(
      list === "people"
        ? { ...ideals, people: ideals.people.filter((person) => person.linkedinUrl !== key) }
        : { ...ideals, [list]: ideals[list].filter((name) => name !== key) },
    );

  const removeButton = (list: Kind, key: string, label: string) => (
    <Button
      variant="ghost"
      size="icon-xs"
      aria-label={t`Remove ${label}`}
      disabled={saving}
      onClick={() => remove(list, key)}
    >
      <X aria-hidden />
    </Button>
  );

  return (
    <div className="space-y-3" data-testid="role-ideals">
      {ideals.people.length ? (
        <ul className="space-y-2">
          {ideals.people.map((person) => (
            <li key={person.linkedinUrl} className="flex items-start gap-2">
              <PersonAvatar
                name={person.name ?? person.linkedinUrl}
                src={profiles.get(person.linkedinUrl)?.profileImageUrl}
                size="sm"
              />
              <div className="min-w-0 flex-1">
                <a
                  href={person.linkedinUrl}
                  target="_blank"
                  rel="noreferrer"
                  className="break-all font-medium underline-offset-2 hover:underline"
                >
                  {person.name ?? person.linkedinUrl}
                </a>
                <IdealPersonLine profile={profiles.get(person.linkedinUrl)} />
                {person.reasons.length ? (
                  <ul className="mt-1 list-disc space-y-0.5 ps-5 text-muted-foreground">
                    {person.reasons.map((reason) => (
                      <li key={reason}>{reason}</li>
                    ))}
                  </ul>
                ) : (
                  <p className="mt-0.5 text-muted-foreground">
                    <Trans>Reasons appear once the profile is read.</Trans>
                  </p>
                )}
              </div>
              {removeButton("people", person.linkedinUrl, person.name ?? person.linkedinUrl)}
            </li>
          ))}
        </ul>
      ) : null}
      {ideals.backgrounds.length ? (
        <div className="space-y-1">
          <span className="text-muted-foreground">
            <Trans>Backgrounds</Trans>
          </span>
          <ul className="space-y-1">
            {ideals.backgrounds.map((text) => (
              <li key={text} className="flex items-start justify-between gap-2">
                <p className="min-w-0 break-words">{text}</p>
                {removeButton("backgrounds", text, text)}
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      {(["companies", "industries"] as const).map((list) =>
        ideals[list].length ? (
          <div key={list} className="flex flex-wrap items-center gap-1.5">
            <span className="me-1 text-muted-foreground">
              {list === "companies" ? <Trans>Companies</Trans> : <Trans>Industries</Trans>}
            </span>
            {ideals[list].map((name) => (
              <Badge key={name} variant="outline" className="gap-0.5 pe-0.5">
                {name}
                {removeButton(list, name, name)}
              </Badge>
            ))}
          </div>
        ) : null,
      )}
      <form
        className="flex flex-wrap items-center gap-2"
        onSubmit={(event) => {
          event.preventDefault();
          add();
        }}
      >
        <NativeSelect
          size="sm"
          aria-label={t`Kind`}
          value={kind}
          onChange={(event) => setKind(event.target.value as Kind)}
        >
          <NativeSelectOption value="people">{t`Person (profile link)`}</NativeSelectOption>
          <NativeSelectOption value="companies">{t`Company`}</NativeSelectOption>
          <NativeSelectOption value="industries">{t`Industry`}</NativeSelectOption>
          <NativeSelectOption value="backgrounds">{t`Background (describe)`}</NativeSelectOption>
        </NativeSelect>
        <Input
          className="h-8 min-w-48 flex-1"
          aria-label={t`Ideal`}
          placeholder={
            kind === "people"
              ? t`Profile link`
              : kind === "companies"
                ? t`Company name`
                : kind === "industries"
                  ? t`Industry`
                  : t`Kind of person or work`
          }
          value={text}
          disabled={saving}
          onChange={(event) => setText(event.target.value)}
        />
        <Button type="submit" size="sm" variant="outline" disabled={saving || !text.trim()}>
          <Trans>Add</Trans>
        </Button>
      </form>
      {error ? <p className="text-destructive">{error}</p> : null}
    </div>
  );
}

/** The person's headline and current job, the way a candidate row shows them. */
function IdealPersonLine({ profile }: { profile: IdealProfile | undefined }) {
  if (!profile) return null;
  const job = profile.experience.find((entry) => entry.is_current) ?? profile.experience[0];
  return (
    <div className="flex min-w-0 flex-wrap items-center gap-x-1.5 text-muted-foreground">
      {profile.headline ? <span className="min-w-0 truncate">{profile.headline}</span> : null}
      {job?.company_name ? (
        <OrgBadge
          name={job.company_name}
          label={job.title ? `${job.title} · ${job.company_name}` : job.company_name}
          src={job.company_logo_url}
          host={job.company_url ? (URL.parse(job.company_url)?.host ?? null) : null}
          description={job.company_industry}
        />
      ) : null}
    </div>
  );
}
