import { Trans, useLingui } from "@lingui/react/macro";
import type { RecruitingContactTouch } from "@rakazo/contracts";
import {
  Button,
  Checkbox,
  Input,
  NativeSelect,
  NativeSelectOption,
  Textarea,
} from "@rakazo/ui-web";
import { NotebookPen, Star } from "lucide-react";
import type { FormEvent } from "react";
import { useId, useState } from "react";
import { rpc } from "../../shared/rpc";
import { relativeTime } from "./activity";
import { formatDate, useKeyedRead } from "./shared";

type Channel = RecruitingContactTouch["channel"];

/**
 * The recruiter's own follow-up on one person in a role: a private star (this role, or kept warm
 * across roles), when they were last contacted here and in other roles, and contacts logged
 * outside email. Every write is the same function the role agent's recruiting_reminders tool calls.
 */
export function CandidateFollowUp({
  roleId,
  candidateKey,
  reminderKeys = [candidateKey],
  refreshSignal = 0,
}: {
  roleId: string;
  /** The person's role-candidate reminder key ("sourced:<key>"). */
  candidateKey: string;
  /** Every reminder key of the person (search result and CRM record). */
  reminderKeys?: readonly string[];
  refreshSignal?: number;
}) {
  const { t, i18n } = useLingui();
  const channelLabel = useChannelLabel();
  const locale = i18n?.locale || "en";
  const [reload, setReload] = useState(0);
  const [logging, setLogging] = useState(false);
  const [failed, setFailed] = useState(false);
  const warmId = useId();
  const key = JSON.stringify([roleId, candidateKey]);
  const focus = useKeyedRead(
    `focus:${key}`,
    () => rpc.recruiting.focus.list({ roleId, candidateKeys: [candidateKey] }),
    {},
    [refreshSignal, reload],
  );
  const summary = useKeyedRead(
    `contact-summary:${key}`,
    () => rpc.recruiting.touches.summary({ roleId, candidateKey }),
    {},
    [refreshSignal, reload],
  );
  const stars = focus.data?.items ?? [];
  const roleStar = stars.find((item) => item.scope === "role");
  const warmStar = stars.find((item) => item.scope === "account");
  const star = roleStar ?? warmStar;
  const write = async (change: () => Promise<unknown>) => {
    setFailed(false);
    try {
      await change();
      setReload((value) => value + 1);
      return true;
    } catch {
      setFailed(true);
      return false;
    }
  };
  const setStar = (scope: "role" | "account", starred: boolean, reason?: string) =>
    write(() =>
      rpc.recruiting.focus.set({
        candidateKey,
        scope,
        ...(scope === "role" ? { roleId } : {}),
        starred,
        ...(reason !== undefined ? { reason } : {}),
      }),
    );
  const now = Date.now();
  const facts = summary.data;
  const otherRoles = facts?.otherRoles ?? [];
  const lastElsewhere = otherRoles.find((role) => role.lastContacted)?.lastContacted;

  return (
    <section aria-label={t`Follow-up`} className="space-y-2 text-sm">
      <div className="flex flex-wrap items-center gap-2">
        <Button
          size="sm"
          variant="outline"
          aria-pressed={Boolean(roleStar)}
          disabled={focus.loading}
          onClick={() => setStar("role", !roleStar)}
        >
          <Star size={15} aria-hidden fill={roleStar ? "currentColor" : "none"} />
          {roleStar ? <Trans>Starred</Trans> : <Trans>Star</Trans>}
        </Button>
        {star ? (
          <label htmlFor={warmId} className="flex items-center gap-1.5 text-muted-foreground">
            <Checkbox
              id={warmId}
              checked={Boolean(warmStar)}
              onCheckedChange={(checked) => setStar("account", Boolean(checked))}
            />
            <Trans>Keep warm across roles</Trans>
          </label>
        ) : null}
        <Button size="sm" variant="ghost" onClick={() => setLogging((value) => !value)}>
          <NotebookPen size={15} aria-hidden />
          <Trans>Log a contact</Trans>
        </Button>
      </div>
      {star ? (
        <StarReason
          key={star.id}
          initial={star.reason ?? ""}
          onSave={(reason) => setStar(star.scope, true, reason)}
        />
      ) : null}
      {star && !star.nextStep ? (
        <p className="text-muted-foreground">
          <Trans>No next step yet. Add a reminder under Tasks.</Trans>
        </p>
      ) : null}
      {star?.nextStep ? (
        <p className="text-muted-foreground">
          <Trans>Next:</Trans> {star.nextStep.title} ·{" "}
          <time dateTime={star.nextStep.dueAt} title={formatDate(star.nextStep.dueAt)}>
            {relativeTime(star.nextStep.dueAt, locale, now)}
          </time>
        </p>
      ) : null}
      {lastElsewhere ? (
        <p
          className="text-muted-foreground"
          title={otherRoles.map((role) => role.title).join(", ")}
        >
          {otherRoles.length === 1 ? (
            <Trans>Emailed in another role {relativeTime(lastElsewhere, locale, now)}</Trans>
          ) : (
            <Trans>
              Emailed in {otherRoles.length} other roles, last{" "}
              {relativeTime(lastElsewhere, locale, now)}
            </Trans>
          )}
        </p>
      ) : null}
      {facts?.lastLogged ? (
        <p className="text-muted-foreground">
          <Trans>
            Last logged contact: {channelLabel(facts.lastLogged.channel)},{" "}
            {relativeTime(facts.lastLogged.happenedAt, locale, now)}
          </Trans>
        </p>
      ) : null}
      {logging ? (
        <LogContactForm
          roleId={roleId}
          reminderKeys={reminderKeys}
          onCancel={() => setLogging(false)}
          onSave={async (fields) => {
            if (await write(() => rpc.recruiting.touches.log({ roleId, candidateKey, ...fields })))
              setLogging(false);
          }}
        />
      ) : null}
      {failed ? (
        <p role="alert" className="text-destructive">
          <Trans>Could not save. Try again.</Trans>
        </p>
      ) : null}
    </section>
  );
}

/** The lingui macro translates `t` only where it comes from useLingui() in the same scope. */
function useChannelLabel() {
  const { t } = useLingui();
  const labels: Record<Channel, string> = {
    phone: t`Phone`,
    linkedin: t`LinkedIn`,
    meeting: t`Meeting`,
    video: t`Video call`,
    message: t`Text message`,
    other: t`Other`,
  };
  return (channel: Channel) => labels[channel];
}

function StarReason({ initial, onSave }: { initial: string; onSave: (reason: string) => void }) {
  const { t } = useLingui();
  const [value, setValue] = useState(initial);
  return (
    <Input
      aria-label={t`Why starred`}
      placeholder={t`Why starred (optional)`}
      value={value}
      maxLength={1000}
      onChange={(event) => setValue(event.target.value)}
      onBlur={() => {
        if (value.trim() !== initial.trim()) onSave(value.trim());
      }}
    />
  );
}

function LogContactForm({
  roleId,
  reminderKeys,
  onSave,
  onCancel,
}: {
  roleId: string;
  reminderKeys: readonly string[];
  onSave: (fields: {
    channel: Channel;
    happenedAt: string;
    outcome: string;
    nextStep?: string;
    closesReminderIds?: string[];
  }) => Promise<void>;
  onCancel: () => void;
}) {
  const { t } = useLingui();
  const channelLabel = useChannelLabel();
  const [channel, setChannel] = useState<Channel>("phone");
  const [outcome, setOutcome] = useState("");
  const [nextStep, setNextStep] = useState("");
  const [closing, setClosing] = useState<string[]>([]);
  const [saving, setSaving] = useState(false);
  const formId = useId();
  // This role's reminders for the person and those tied to no role, as the star counts them.
  const open = useKeyedRead(`open-reminders:${roleId}:${reminderKeys.join(",")}`, async () => {
    const read = await rpc.recruiting.reminders.list({
      candidateKeys: [...reminderKeys],
      status: "open",
    });
    return { items: read.items.filter((item) => !item.roleId || item.roleId === roleId) };
  });
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!outcome.trim()) return;
    setSaving(true);
    try {
      await onSave({
        channel,
        happenedAt: new Date().toISOString(),
        outcome: outcome.trim(),
        ...(nextStep.trim() ? { nextStep: nextStep.trim() } : {}),
        ...(closing.length ? { closesReminderIds: closing } : {}),
      });
    } finally {
      setSaving(false);
    }
  };
  const channels: Channel[] = ["phone", "linkedin", "meeting", "video", "message", "other"];
  return (
    <form onSubmit={submit} className="space-y-2 rounded-lg border p-3">
      <NativeSelect
        aria-label={t`How`}
        value={channel}
        onChange={(event) => setChannel(event.target.value as Channel)}
      >
        {channels.map((item) => (
          <NativeSelectOption key={item} value={item}>
            {channelLabel(item)}
          </NativeSelectOption>
        ))}
      </NativeSelect>
      <Textarea
        aria-label={t`What came of it`}
        placeholder={t`What came of it`}
        value={outcome}
        maxLength={2000}
        autoFocus
        onChange={(event) => setOutcome(event.target.value)}
      />
      <Input
        aria-label={t`Next step`}
        placeholder={t`Next step (optional)`}
        value={nextStep}
        maxLength={1000}
        onChange={(event) => setNextStep(event.target.value)}
      />
      {open.data?.items.length ? (
        <fieldset className="space-y-1">
          <legend className="text-muted-foreground">
            <Trans>Settled by this contact</Trans>
          </legend>
          {open.data.items.map((item) => (
            <label
              key={item.id}
              htmlFor={`${formId}-${item.id}`}
              className="flex items-center gap-2"
            >
              <Checkbox
                id={`${formId}-${item.id}`}
                checked={closing.includes(item.id)}
                onCheckedChange={(checked) =>
                  setClosing((ids) =>
                    checked ? [...ids, item.id] : ids.filter((id) => id !== item.id),
                  )
                }
              />
              <span className="min-w-0 break-words">{item.title}</span>
            </label>
          ))}
        </fieldset>
      ) : null}
      <div className="flex justify-end gap-2">
        <Button type="button" size="sm" variant="ghost" onClick={onCancel}>
          <Trans>Cancel</Trans>
        </Button>
        <Button type="submit" size="sm" disabled={saving || !outcome.trim()}>
          <Trans>Save</Trans>
        </Button>
      </div>
    </form>
  );
}
