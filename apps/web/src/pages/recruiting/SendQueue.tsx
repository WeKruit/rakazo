import { Trans, useLingui } from "@lingui/react/macro";
import type { RecruitingRoleCampaign } from "@rakazo/contracts";
import { Button } from "@rakazo/ui-web";
import { useState } from "react";

const ACTIVE = 1;
const PAUSED = 2;
const BOUNCED = -1;
const SHOWN = 5;

/**
 * Who the role's sending campaign has emailed and who is still waiting for their first email, with
 * when that goes out. Sending now or resuming is asked in the role's chat, whose card confirms it;
 * pausing sends nothing, so it takes effect in one press with no card (P17).
 */
export function SendQueue(props: {
  campaign: RecruitingRoleCampaign | undefined;
  onAskChat?: (message: string) => void;
  /** Pauses the campaign at once; resolves once the mail service has it paused. */
  onPause?: () => Promise<void>;
}) {
  const { t } = useLingui();
  const [pausing, setPausing] = useState(false);
  const [pauseFailed, setPauseFailed] = useState(false);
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
        {props.onAskChat ? (
          <Button
            onClick={() =>
              props.onAskChat?.(
                paused
                  ? t`Resume sending this role's emails to everyone not emailed yet.`
                  : t`Send the queued emails now.`,
              )
            }
          >
            {paused ? <Trans>Resume sending</Trans> : <Trans>Send now</Trans>}
          </Button>
        ) : null}
      </div>
    </section>
  );
}
