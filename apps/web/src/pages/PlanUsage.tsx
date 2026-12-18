import { useLingui } from "@lingui/react/macro";
import type { UsageCosts as Costs } from "@rakazo/contracts";
import { cn, Progress } from "@rakazo/ui-web";

type Plan = NonNullable<Costs["plan"]>;
type Meter = Plan["emailLookups"];

/**
 * The account's plan: a meter per limit with what is left. Sending addresses are the product's
 * concern and never shown (maintainer decision 2026-12-18).
 */
export function PlanUsage({ plan }: { plan: Plan }) {
  const { t } = useLingui();
  return (
    <section
      className="space-y-4 rounded-xl border border-border px-4 py-4"
      data-testid="usage-plan"
    >
      <h4 className="text-[14px] font-medium text-foreground">{plan.name}</h4>
      <ul aria-label={t`Plan`} className="space-y-3">
        <PlanMeter name={t`Email lookups this month`} value={plan.emailLookups} />
      </ul>
    </section>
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
