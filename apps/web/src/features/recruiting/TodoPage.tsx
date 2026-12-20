import { useLingui } from "@lingui/react/macro";
import type { Group } from "@rakazo/contracts";
import { Button } from "@rakazo/ui-web";
import { PanelLeftOpen } from "lucide-react";
import type { RecruitingReadCache } from "../../shared/recruiting-read-cache";
import { isRoleConversation } from "../../shared/role-conversation";
import { TodayList } from "./TodayList";

/**
 * Everything waiting on the recruiter across roles, on its own page: the same Today read Home and
 * Kruit use, and the same cards, answered where they open.
 */
export function TodoPage({
  groups,
  readCache,
  readCacheScope,
  refreshSignal,
  onNavigate,
  onOpenNavigation,
  navigationCollapsed = false,
}: {
  groups: readonly Group[];
  readCache?: RecruitingReadCache;
  readCacheScope: string | undefined;
  refreshSignal: number;
  onNavigate: (href: string) => void;
  onOpenNavigation?: () => void;
  navigationCollapsed?: boolean;
}) {
  const { t } = useLingui();
  const roleGroups = new Map(
    groups.flatMap((group) =>
      !group.archivedAt && isRoleConversation(group) && group.roleId
        ? [[group.roleId, group] as const]
        : [],
    ),
  );
  return (
    <main className="rk-scroll min-h-0 min-w-0 flex-1 overflow-y-auto bg-background">
      <div className="mx-auto flex w-full max-w-5xl flex-col gap-4 px-4 py-6 md:px-8 md:py-10">
        {onOpenNavigation ? (
          <Button
            variant="ghost"
            size="icon-sm"
            className={navigationCollapsed ? undefined : "md:hidden"}
            aria-label={t`Open navigation`}
            onClick={onOpenNavigation}
          >
            <PanelLeftOpen size={19} aria-hidden="true" />
          </Button>
        ) : null}
        <TodayList
          key={readCacheScope}
          scope={readCacheScope}
          readCache={readCache}
          refreshSignal={refreshSignal}
          roleGroups={roleGroups}
          project={null}
          onNavigate={onNavigate}
        />
      </div>
    </main>
  );
}
