import { Trans, useLingui } from "@lingui/react/macro";
import type { RecruitingRoleCampaign } from "@rakazo/contracts";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  Button,
} from "@rakazo/ui-web";
import { useState } from "react";

const ACTIVE = 1;
const PAUSED = 2;
const BOUNCED = -1;
const SHOWN = 5;

/**
 * Who the role's sending campaign has emailed and who is still waiting for their first email, with
 * when that goes out. Pausing sends nothing, so it takes effect in one press with no card (P17).
 * Send now opens one dialog listing who gets which email now; its press is the recruiter's one
 * confirmation for these already-confirmed people (maintainer 11-29). Resuming is asked in the
 * role's chat, whose card confirms it.
 */
export function SendQueue(props: {
  campaign: RecruitingRoleCampaign | undefined;
  onAskChat?: (message: string) => void;
  /** Pauses the campaign at once; resolves once the mail service has it paused. */
  onPause?: () => Promise<void>;
  /** The first email's subject, shown on the Send now dialog. */
  subject?: string | null;
  /** Sends these waiting people now; the press id makes a repeated press change nothing. */
  onSendNow?: (recipients: string[], pressId: string) => Promise<void>;
}) {
  const { t } = useLingui();
  const [pausing, setPausing] = useState(false);
  const [pauseFailed, setPauseFailed] = useState(false);
  const [confirmId, setConfirmId] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const [sendFailed, setSendFailed] = useState(false);
  const read = props.campaign;
  const campaign = read?.status === "ready" ? read.campaign : null;
  if (!read || !campaign) return null;
  // Only a read that reports contact times can tell waiting from emailed.
  if (read.leads.some((lead) => lead.contactedAt === undefined)) return null;
  const waiting = read.leads.filter((lead) => !lead.contactedAt && lead.status !== BOUNCED);
  const emailed = read.leads.filter((lead) => lead.contactedAt);
  const bounced = read.leads.filter((lead) => lead.status === BOUNCED).length;
  const paused = campaign.status === PAUSED;
  if (!waiting.length || (campaign.status !== ACTIVE && !paused)) return null;
  // The press confirms the people it lists, so it is offered only on a full list.
  const canSendNow =
    Boolean(props.onSendNow) && !paused && !read.nextLeadCursor && read.leadsComplete !== false;
  const when = read.queuedFirstEmail;
  const names = waiting.slice(0, SHOWN).map((lead) => lead.name || lead.email);
  const more = waiting.length - names.length;
  // Each name sits beside its own status: "Ada Chen · 1 emailed" read as Ada emailed (sim 11-20).
  const waitingNames = `${names.join(", ")}${more > 0 ? t` and ${more} more` : ""}`;
  const moreEmailed = emailed.length - SHOWN;
  const emailedNames = `${emailed
    .slice(0, SHOWN)
    .map((lead) => lead.name || lead.email)
    .join(", ")}${moreEmailed > 0 ? t` and ${moreEmailed} more` : ""}`;
  return (
    <section
      aria-label={t`Waiting to send`}
      className="flex flex-wrap items-center justify-between gap-3 rounded-xl border bg-card p-4 text-sm"
    >
      <div className="min-w-0 space-y-1">
        <p className="font-medium">
          {paused
            ? t`Sending is paused · ${waiting.length} not emailed yet`
            : when && when !== "now"
              ? t`${waiting.length} waiting for their first email · goes out ${when}`
              : t`${waiting.length} waiting for their first email`}
        </p>
        <p className="truncate text-xs text-muted-foreground">
          {t`Not emailed yet: ${waitingNames}`}
          {emailed.length ? ` · ${t`Emailed: ${emailedNames}`}` : ""}
          {bounced ? ` · ${t`${bounced} bounced`}` : ""}
        </p>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        {pauseFailed ? (
          <span role="alert" className="text-xs text-destructive">
            <Trans>Could not pause. Try again.</Trans>
          </span>
        ) : null}
        {props.onPause && !paused ? (
          <Button
            variant="outline"
            disabled={pausing}
            onClick={() => {
              setPausing(true);
              setPauseFailed(false);
              props
                .onPause?.()
                .catch(() => setPauseFailed(true))
                .finally(() => setPausing(false));
            }}
          >
            <Trans>Pause sending</Trans>
          </Button>
        ) : null}
        {canSendNow ? (
          <Button
            onClick={() => {
              setSendFailed(false);
              setConfirmId(crypto.randomUUID());
            }}
          >
            <Trans>Send now</Trans>
          </Button>
        ) : paused && props.onAskChat ? (
          <Button
            onClick={() =>
              props.onAskChat?.(t`Resume sending this role's emails to everyone not emailed yet.`)
            }
          >
            <Trans>Resume sending</Trans>
          </Button>
        ) : null}
      </div>
      <AlertDialog
        open={confirmId !== null}
        onOpenChange={(open) => {
          if (!open && !sending) setConfirmId(null);
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              <Trans>Send these emails now?</Trans>
            </AlertDialogTitle>
            <AlertDialogDescription>
              <Trans>They go out now instead of at the scheduled time.</Trans>
            </AlertDialogDescription>
          </AlertDialogHeader>
          <dl className="space-y-1 text-sm">
            <div>
              <dt className="inline text-muted-foreground">{t`To:`} </dt>
              <dd className="inline">
                {waiting
                  .map((lead) => (lead.name ? `${lead.name} <${lead.email}>` : lead.email))
                  .join(", ")}
              </dd>
            </div>
            {props.subject ? (
              <div>
                <dt className="inline text-muted-foreground">{t`Subject:`} </dt>
                <dd className="inline">{props.subject}</dd>
              </div>
            ) : null}
          </dl>
          {sendFailed ? (
            <p role="alert" className="text-sm text-destructive">
              <Trans>Could not send now. Try again.</Trans>
            </p>
          ) : null}
          <AlertDialogFooter>
            <AlertDialogCancel disabled={sending}>
              <Trans>Cancel</Trans>
            </AlertDialogCancel>
            <AlertDialogAction
              disabled={sending}
              onClick={() => {
                if (!confirmId) return;
                setSending(true);
                setSendFailed(false);
                props
                  .onSendNow?.(
                    waiting.map((lead) => lead.email),
                    confirmId,
                  )
                  .then(() => setConfirmId(null))
                  .catch(() => setSendFailed(true))
                  .finally(() => setSending(false));
              }}
            >
              <Trans>Send now</Trans>
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </section>
  );
}
