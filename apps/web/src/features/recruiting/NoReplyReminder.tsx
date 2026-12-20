import { Trans, useLingui } from "@lingui/react/macro";
import { noReplyDueAt } from "@rakazo/core";
import {
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  Input,
} from "@rakazo/ui-web";
import { BellPlus } from "lucide-react";
import { useState } from "react";
import { rpc } from "../../shared/rpc";
import { useKeyedRead } from "./shared";

const zone = () => Intl.DateTimeFormat().resolvedOptions().timeZone;
const when = (value: Date | string) =>
  new Date(value).toLocaleString(undefined, {
    weekday: "short",
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });

/**
 * "Remind me if no reply" on an email thread whose latest message is ours (PM review 12-15, T17):
 * two steps, the actual date shown, cancelled by their reply, a bounce or an opt-out. Nothing is
 * sent; the reminder lands in Today and in Tasks.
 */
export function NoReplyReminder({
  roleId,
  threadKey,
  personName,
  candidateKey,
  sentAt,
}: {
  roleId: string;
  /** The inbox's thread key. */
  threadKey: string;
  personName: string;
  candidateKey?: string;
  /** Our latest sent message in the thread; null when the person wrote last. */
  sentAt: string | null;
}) {
  const { t } = useLingui();
  const [reload, setReload] = useState(0);
  const [picking, setPicking] = useState(false);
  const [custom, setCustom] = useState("");
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState(false);
  const read = useKeyedRead(
    JSON.stringify(["no-reply", roleId, threadKey]),
    () => rpc.recruiting.reminders.list({ roleId, threadKey, status: "open" }),
    {},
    reload,
  );
  const open = read.data?.items[0];
  async function write(action: () => Promise<unknown>) {
    setSaving(true);
    setFailed(false);
    try {
      await action();
      setPicking(false);
      setReload((value) => value + 1);
    } catch {
      setFailed(true);
    } finally {
      setSaving(false);
    }
  }
  const create = (noReply: { waitBusinessDays?: number; dueAt?: string }) =>
    write(() =>
      rpc.recruiting.reminders.create({
        roleId,
        ...(candidateKey ? { candidateKey } : {}),
        title: t`Follow up with ${personName} if no reply`,
        ...(noReply.dueAt ? { dueAt: noReply.dueAt } : {}),
        noReply: {
          threadKey,
          ...(noReply.waitBusinessDays
            ? { waitBusinessDays: noReply.waitBusinessDays, timeZone: zone() }
            : {}),
        },
      }),
    );
  const error = failed ? (
    <span role="alert" className="text-destructive">
      <Trans>Could not save.</Trans>
    </span>
  ) : null;
  if (open)
    return (
      <span className="flex items-center gap-2">
        <span>
          <Trans>Reminder {when(open.dueAt)} if no reply</Trans>
        </span>
        <Button
          size="sm"
          variant="ghost"
          disabled={saving}
          onClick={() =>
            write(() => rpc.recruiting.reminders.update({ id: open.id, status: "dismissed" }))
          }
        >
          <Trans>Cancel reminder</Trans>
        </Button>
        {error}
      </span>
    );
  if (!sentAt || read.loading) return null;
  const sent = new Date(sentAt);
  if (picking)
    return (
      <span className="flex items-center gap-2">
        <Input
          type="datetime-local"
          aria-label={t`Remind me on`}
          className="h-8 w-auto"
          value={custom}
          onChange={(event) => setCustom(event.target.value)}
        />
        <Button
          size="sm"
          disabled={saving || !custom || Number.isNaN(Date.parse(custom))}
          onClick={() => create({ dueAt: new Date(custom).toISOString() })}
        >
          <Trans>Save</Trans>
        </Button>
        <Button size="sm" variant="ghost" onClick={() => setPicking(false)}>
          <Trans>Cancel</Trans>
        </Button>
        {error}
      </span>
    );
  return (
    <span className="flex items-center gap-2">
      <DropdownMenu>
        <DropdownMenuTrigger disabled={saving} render={<Button size="sm" variant="ghost" />}>
          <BellPlus size={14} aria-hidden />
          <Trans>Remind me if no reply</Trans>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-auto min-w-52">
          {[3, 5].map((days) => (
            <DropdownMenuItem key={days} onClick={() => create({ waitBusinessDays: days })}>
              <Trans>
                In {days} weekdays · {when(noReplyDueAt(sent, days, zone()))}
              </Trans>
            </DropdownMenuItem>
          ))}
          <DropdownMenuItem onClick={() => setPicking(true)}>
            <Trans>Pick a date…</Trans>
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
      {error}
    </span>
  );
}
