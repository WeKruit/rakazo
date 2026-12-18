import { useLingui } from "@lingui/react/macro";
import type { FreeAddressRequest, UsageCosts as Costs } from "@rakazo/contracts";
import { cn, Progress } from "@rakazo/ui-web";
import { useEffect, useState } from "react";
import { rpc } from "../lib/rpc";
import { MailboxPurchase } from "./MailboxPurchase";
import { SendingAddressClaim } from "./recruiting/SendingAddressClaim";

type Plan = NonNullable<Costs["plan"]>;
type Meter = Plan["mailboxes"];

/** The account's plan: a meter per limit with what is left, then extra sending addresses. */
export function PlanUsage({ plan, onChanged }: { plan: Plan; onChanged?: () => void }) {
  const { t } = useLingui();
  const meters: { key: string; name: string; value: Meter }[] = [
    { key: "mailboxes", name: t`Sending addresses`, value: plan.mailboxes },
    { key: "contacted", name: t`People contacted`, value: plan.contactedPeople },
    { key: "shortlist", name: t`Shortlisted`, value: plan.shortlist },
    { key: "emailLookups", name: t`Email lookups this month`, value: plan.emailLookups },
  ];
  return (
    <section
      className="space-y-4 rounded-xl border border-border px-4 py-4"
      data-testid="usage-plan"
    >
      <h4 className="text-[14px] font-medium text-foreground">{plan.name}</h4>
      <ul aria-label={t`Plan`} className="space-y-3">
        {meters.map((meter) => (
          <PlanMeter key={meter.key} name={meter.name} value={meter.value} />
        ))}
      </ul>
      <FreeAddress held={plan.mailboxes.used} onChanged={onChanged} />
      <MailboxPurchase onChanged={onChanged} />
    </section>
  );
}

/**
 * The addresses the account's candidate emails go out from, always listed here; an account
 * without one asks for its free one here too (as on Home).
 */
function FreeAddress({ held, onChanged }: { held: number; onChanged?: () => void }) {
  const [request, setRequest] = useState<FreeAddressRequest | null | undefined>(undefined);
  useEffect(() => {
    let active = true;
    rpc.onboarding
      .setup({})
      .then((setup) => {
        if (!active) return;
        if (setup.addressRequest) setRequest(setup.addressRequest);
        else if (setup.sendingAddresses.length)
          setRequest({
            state: "ready",
            email: setup.sendingAddresses[0]!,
            addresses: setup.sendingAddresses,
          });
        else setRequest(setup.sendingIncluded && held === 0 ? null : undefined);
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, [held]);
  if (request === undefined) return null;
  return (
    <SendingAddressClaim
      request={request}
      onRequested={(next) => {
        setRequest(next);
        onChanged?.();
      }}
    />
  );
}

function PlanMeter({ name, value }: { name: string; value: Meter }) {
  const { t } = useLingui();
  const { used, limit } = value;
  const left = limit === null ? null : Math.max(0, limit - used);
  const full = left === 0;
  return (
    <li className="space-y-1.5" data-testid="plan-meter">
      <div className="flex items-baseline justify-between gap-3 text-[12.5px] tabular-nums">
        <span className="text-foreground">{name}</span>
        <span className={cn("text-foreground/70", full && "text-destructive")}>
          {limit === null
            ? t`${used} · no limit`
            : full
              ? t`${used} of ${limit} · none left`
              : t`${used} of ${limit} · ${left} left`}
        </span>
      </div>
      {limit === null ? null : (
        <Progress
          aria-label={name}
          value={Math.min(100, limit ? (used / limit) * 100 : 100)}
          className={cn(full && "[&_[data-slot=progress-indicator]]:bg-destructive")}
        />
      )}
    </li>
  );
}
