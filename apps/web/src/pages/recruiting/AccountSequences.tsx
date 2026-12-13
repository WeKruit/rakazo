import { useLingui } from "@lingui/react/macro";
import { Button } from "@rakazo/ui-web";
import { ArrowUpRight, PanelLeftOpen } from "lucide-react";
import { Link, useSearchParams } from "react-router-dom";
import { SentPeople } from "./SentPeople";

/**
 * The account's Sent emails page: the people emailed, waiting or replied, one row per person and
 * role. Recruiters send messages; the email batches behind them are not shown (decided 2026-12-12).
 */
export function AccountSequences({
  spaceId,
  refreshSignal,
  onOpenNavigation,
}: {
  spaceId: string | undefined;
  refreshSignal: number;
  onOpenNavigation: () => void;
}) {
  const { t } = useLingui();
  const [params] = useSearchParams();
  const role = params.get("role") ?? "all";
  return (
    <main
      className="recruiting-workspace-main rk-scroll min-w-0 flex-1 overflow-y-auto px-4 py-6 md:px-8"
      data-testid="account-sequences"
    >
      <header className="mb-7 flex flex-wrap items-center gap-3">
        <Button
          variant="ghost"
          size="icon-sm"
          aria-label={t`Show navigation`}
          onClick={onOpenNavigation}
        >
          <PanelLeftOpen size={18} aria-hidden />
        </Button>
        <h1 className="flex-1 text-2xl font-semibold">{t`Sent emails`}</h1>
        <Button
          variant="outline"
          nativeButton={false}
          render={<Link to={`/app?${new URLSearchParams({ view: "analytics", role })}`} />}
        >
          {t`View analytics`}
          <ArrowUpRight size={14} aria-hidden />
        </Button>
      </header>
      <SentPeople
        spaceId={spaceId}
        {...(role !== "all" ? { roleId: role } : {})}
        refreshSignal={refreshSignal}
      />
    </main>
  );
}
