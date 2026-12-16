import { Trans, useLingui } from "@lingui/react/macro";
import { ORPCError } from "@orpc/client";
import type { MeetingLinkProvider, StandingChoices } from "@rakazo/contracts";
import { MEETING_LINK_LABELS, MeetingLinkProviderSchema } from "@rakazo/contracts";
import { Button, Textarea, Toggle } from "@rakazo/ui-web";
import type { ReactNode } from "react";
import { useContext, useEffect, useId, useState } from "react";
import { Link } from "react-router-dom";
import { rpc } from "../lib/rpc";
import { errorText } from "../lib/user-error";
import { OpenConnectionsContext } from "../pages/recruiting/shared";

/**
 * Every standing choice the recruiter made, from the one read the agent's standing_choices tool
 * also uses: don't-ask-again sends, routines and the preferences files (the account's and each
 * role's), each with the role it holds for. Approvals and routines are removed here; a
 * preferences file opens where it is edited (account Memory, or the role's memory).
 */
export function StandingChoicesSettings({ connectionsOpen }: { connectionsOpen?: boolean }) {
  const { t } = useLingui();
  const [choices, setChoices] = useState<StandingChoices | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [removing, setRemoving] = useState<string | null>(null);

  useEffect(() => {
    // Recheck Zoom when the recruiter returns from signing in.
    if (connectionsOpen) return;
    let live = true;
    rpc.standingChoices
      .list()
      .then((read) => live && setChoices(read))
      .catch((err) => live && setError(errorText(err, t`Could not load standing choices`)));
    return () => {
      live = false;
    };
  }, [connectionsOpen, t]);

  async function remove(item: { id: string }) {
    setRemoving(item.id);
    setError(null);
    try {
      await rpc.standingChoices.remove({ id: item.id });
      setChoices((current) =>
        current
          ? {
              ...current,
              approvals: current.approvals.filter((row) => row.id !== item.id),
              schedules: current.schedules.filter((row) => row.id !== item.id),
            }
          : current,
      );
    } catch (err) {
      setError(errorText(err, t`Could not remove it`));
    } finally {
      setRemoving(null);
    }
  }

  const scope = (roleTitle: string | null) => roleTitle ?? t`All roles`;
  const rows = choices
    ? [
        ...choices.approvals.map((row) => ({
          item: { id: row.id },
          text:
            row.kind === "reply"
              ? t`Send replies without asking`
              : t`Send first emails without asking`,
          scope: scope(row.roleTitle),
        })),
        ...choices.schedules.map((row) => ({
          item: { id: row.id },
          text: row.active ? row.name : t`${row.name} (paused)`,
          scope: scope(row.roleTitle),
        })),
      ]
    : [];

  return (
    <section
      className="rounded-xl border border-border px-4 py-4"
      data-testid="standing-choices-settings"
    >
      <h3 className="text-[15px] font-medium text-foreground">
        <Trans>Preferences</Trans>
      </h3>
      {error ? <p className="mt-3 text-[13px] text-destructive">{error}</p> : null}
      {!choices && !error ? (
        <p className="mt-3 text-[13px] text-muted-foreground">
          <Trans>Loading…</Trans>
        </p>
      ) : null}
      {choices ? <PreferencesByScope choices={choices} onSaved={setChoices} /> : null}
      {/* Don't-ask-again rules appear only once the recruiter has made one, to stay removable (P17). */}
      {rows.length ? (
        <>
          <h4 className="mt-5 text-[13.5px] font-medium text-foreground/85">
            <Trans>Standing choices</Trans>
          </h4>
          <ul className="mt-2 space-y-2">
            {rows.map((row) => (
              <li
                key={row.item.id}
                className="flex items-center justify-between gap-3 rounded-lg border border-border px-3.5 py-2"
              >
                <span className="min-w-0 text-[13.5px] text-foreground/75">
                  {row.text}
                  <span className="ms-2 text-muted-foreground">{row.scope}</span>
                </span>
                <Button
                  variant="ghost"
                  size="sm"
                  className="text-muted-foreground"
                  disabled={removing === row.item.id}
                  onClick={() => remove(row.item)}
                >
                  <Trans>Remove</Trans>
                </Button>
              </li>
            ))}
          </ul>
        </>
      ) : null}
    </section>
  );
}

export type PreferenceFile = StandingChoices["preferences"][number];
type RolePreferences = StandingChoices["roles"][number];

/**
 * Every preference in one place: the account's, which every role follows, then each role's own
 * preferences, nice-to-haves and ideals. The text files are edited here through the same memory
 * the agents read and write; a role's requirements open on its job brief.
 */
function PreferencesByScope({
  choices,
  onSaved,
}: {
  choices: StandingChoices;
  onSaved: (next: StandingChoices) => void;
}) {
  const account = choices.preferences.find((file) => file.groupId === null);
  const roleIds = [
    ...new Set([
      ...choices.preferences.flatMap((file) => (file.roleId ? [file.roleId] : [])),
      ...choices.roles.map((role) => role.roleId),
    ]),
  ];
  const replace = (saved: PreferenceFile) =>
    onSaved({
      ...choices,
      preferences: choices.preferences.map((file) =>
        file.groupId === saved.groupId ? saved : file,
      ),
    });
  return (
    <div className="mt-4 space-y-3" data-testid="preferences-by-scope">
      {account ? (
        <PreferenceScope title={<Trans>All roles</Trans>}>
          <MeetingLinkChoice
            value={choices.meetingLink}
            onSaved={(meetingLink) => onSaved({ ...choices, meetingLink })}
          />
          <PreferenceFileEditor file={account} onSaved={replace} />
        </PreferenceScope>
      ) : null}
      {roleIds.map((roleId) => {
        const file = choices.preferences.find((item) => item.roleId === roleId);
        const role = choices.roles.find((item) => item.roleId === roleId);
        return (
          <PreferenceScope
            key={roleId}
            title={role?.roleTitle ?? file?.roleTitle}
            action={
              <Button
                variant="ghost"
                size="sm"
                className="text-muted-foreground"
                render={<Link to={`/app?view=roles&detail=${encodeURIComponent(roleId)}`} />}
              >
                <Trans>Open role</Trans>
              </Button>
            }
          >
            {role ? <RoleSoftRequirements role={role} /> : null}
            {file ? <PreferenceFileEditor file={file} onSaved={replace} /> : null}
          </PreferenceScope>
        );
      })}
    </div>
  );
}

/** How interview video links are made, through the same write the agent's standing_choices uses. */
function MeetingLinkChoice({
  value,
  onSaved,
}: {
  value: StandingChoices["meetingLink"];
  onSaved: (next: StandingChoices["meetingLink"]) => void;
}) {
  const { t } = useLingui();
  const labelId = useId();
  const openConnections = useContext(OpenConnectionsContext);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  async function choose(provider: MeetingLinkProvider) {
    if (provider === value.provider || saving) return;
    setSaving(true);
    setError(null);
    try {
      onSaved(await rpc.standingChoices.setMeetingLink({ provider }));
    } catch (err) {
      setError(errorText(err, t`Could not save it`));
    } finally {
      setSaving(false);
    }
  }
  const needsZoom = value.provider === "zoom" && !value.zoomConnected;
  return (
    <div className="mt-2" data-testid="meeting-link-choice">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <span id={labelId} className="text-[13px] text-foreground/75">
          <Trans>Meeting link</Trans>
        </span>
        <fieldset
          aria-labelledby={labelId}
          disabled={saving}
          className="grid min-w-0 grid-cols-2 gap-1 rounded-lg bg-muted p-1"
        >
          {MeetingLinkProviderSchema.options.map((provider) => (
            <Toggle
              key={provider}
              pressed={value.provider === provider}
              onPressedChange={() => void choose(provider)}
              className="text-[13px] aria-pressed:bg-background aria-pressed:shadow-sm"
            >
              {MEETING_LINK_LABELS[provider]}
            </Toggle>
          ))}
        </fieldset>
      </div>
      {needsZoom ? (
        <div className="mt-2 flex flex-wrap items-center justify-between gap-2">
          <p className="text-[12.5px] text-muted-foreground">
            <Trans>Zoom isn’t connected. You can approve Google Meet for each interview.</Trans>
          </p>
          {openConnections ? (
            <Button size="sm" variant="outline" onClick={openConnections}>
              <Trans>Connect Zoom</Trans>
            </Button>
          ) : null}
        </div>
      ) : null}
      {error ? <p className="mt-1.5 text-[12.5px] text-destructive">{error}</p> : null}
    </div>
  );
}

function PreferenceScope({
  title,
  action,
  children,
}: {
  title: ReactNode;
  action?: ReactNode;
  children: ReactNode;
}) {
  return (
    <div className="rounded-lg border border-border px-3.5 py-2.5">
      <div className="flex items-center justify-between gap-3">
        <span className="text-[13.5px] font-medium text-foreground/85">{title}</span>
        {action}
      </div>
      <div className="mt-2 space-y-2 text-[13px]">{children}</div>
    </div>
  );
}

function RoleSoftRequirements({ role }: { role: RolePreferences }) {
  const rows: [ReactNode, string[]][] = [
    [<Trans key="n">Nice-to-haves</Trans>, role.niceToHaves],
    [
      <Trans key="p">Ideal people</Trans>,
      role.idealPeople.map((person) => person.name ?? person.linkedinUrl),
    ],
    [<Trans key="c">Ideal companies</Trans>, role.idealCompanies],
    [<Trans key="i">Ideal industries</Trans>, role.idealIndustries],
    [<Trans key="b">Ideal backgrounds</Trans>, role.idealBackgrounds],
  ];
  return (
    <dl className="grid gap-x-3 gap-y-1 sm:grid-cols-[minmax(7rem,auto)_1fr]">
      {rows
        .filter(([, items]) => items.length)
        .map(([label, items], index) => (
          <div key={index} className="contents">
            <dt className="text-muted-foreground">{label}</dt>
            <dd className="min-w-0 break-words text-foreground/75">{items.join(" · ")}</dd>
          </div>
        ))}
    </dl>
  );
}

export function PreferenceFileEditor({
  file,
  onSaved,
  compact = false,
}: {
  file: PreferenceFile;
  onSaved: (saved: PreferenceFile) => void;
  /** Shown beside other work: a long file scrolls inside a short box. */
  compact?: boolean;
}) {
  const { t } = useLingui();
  const [draft, setDraft] = useState(file.content);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => setDraft(file.content), [file.content]);
  async function save() {
    setSaving(true);
    setError(null);
    try {
      const saved = await rpc.standingChoices.savePreferences({
        groupId: file.groupId,
        content: draft,
        expectedRevision: file.revision,
      });
      onSaved({
        ...file,
        documentId: saved.id,
        content: saved.content,
        revision: saved.revision,
        updatedAt: saved.updatedAt,
      });
    } catch (err) {
      setError(
        err instanceof ORPCError && err.code === "CONFLICT"
          ? t`Changed meanwhile. Reopen to see the latest.`
          : errorText(err, t`Could not save`),
      );
    } finally {
      setSaving(false);
    }
  }
  return (
    <div className="space-y-1.5">
      <Textarea
        aria-label={
          file.roleTitle ? t`Preferences for ${file.roleTitle}` : t`Preferences for all roles`
        }
        className={compact ? "max-h-48 min-h-16 text-[13px]" : "min-h-16 text-[13px]"}
        value={draft}
        onChange={(event) => setDraft(event.target.value)}
      />
      <div className="flex items-center gap-2">
        <Button
          size="sm"
          variant="outline"
          disabled={saving || draft === file.content}
          onClick={() => save()}
        >
          <Trans>Save</Trans>
        </Button>
        {error ? <span className="text-destructive">{error}</span> : null}
      </div>
    </div>
  );
}

/** The recruiter's preferences files from the one standing-choices read, kept current on save. */
export function usePreferenceFiles() {
  const [files, setFiles] = useState<readonly PreferenceFile[] | null>(null);
  useEffect(() => {
    let live = true;
    // Preferences are a side section: any failure, even a missing client, leaves them out.
    Promise.resolve()
      .then(() => rpc.standingChoices.list())
      .then((read) => live && setFiles(read.preferences))
      .catch(() => live && setFiles([]));
    return () => {
      live = false;
    };
  }, []);
  const replace = (saved: PreferenceFile) =>
    setFiles(
      (current) =>
        current?.map((file) => (file.groupId === saved.groupId ? saved : file)) ?? current,
    );
  return { files, replace };
}
