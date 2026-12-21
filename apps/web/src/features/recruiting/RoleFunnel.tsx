import { Trans, useLingui } from "@lingui/react/macro";
import type { Group } from "@rakazo/contracts";
import { ChevronRight } from "lucide-react";
import { Link, useSearchParams } from "react-router-dom";
import { CountUp } from "../../shared/motion";
import type { RecruitingReadCache } from "../../shared/recruiting-read-cache";
import { isRoleConversation } from "../../shared/role-conversation";
import { dashboardStageView } from "./dashboard";
import { useOverview } from "./HomeDashboard";

/**
 * One role's stage counts across the top of its page, read from the same overview Home's
 * Outreach funnel uses (same groups, so the same cached read), each opening the list that owns it.
 */
export function RoleFunnel({
  groupId,
  groups,
  readCache,
  readCacheScope,
  refreshSignal,
}: {
  groupId: string;
  groups: readonly Group[];
  readCache?: RecruitingReadCache;
  readCacheScope?: string;
  refreshSignal: number;
}) {
  const { t } = useLingui();
  const [params] = useSearchParams();
  const activeGroups = groups.filter((group) => !group.archivedAt && isRoleConversation(group));
  const overview = useOverview(
    activeGroups,
    readCache,
    readCacheScope,
    refreshSignal,
    !groups.length,
  );
  const role = overview.data?.roles.find((entry) => entry.groupId === groupId);
  if (!role) return null;
  const partial = overview.data?.incompleteGroups.includes(groupId) ?? false;
  const bookings = overview.data?.bookings.filter((entry) => entry.groupId === groupId) ?? [];
  const interviews =
    !bookings.length && overview.data?.bookingUnknownGroups.includes(groupId)
      ? null
      : bookings.length;
  const stages = [
    {
      key: "shortlisted",
      label: t`Shortlisted`,
      count: role.shortlisted,
      view: dashboardStageView("shortlisted"),
    },
    {
      key: "contacted",
      label: t`Contacted`,
      count: role.contacted,
      view: dashboardStageView("contacted"),
    },
    {
      key: "replied",
      label: t`Replied`,
      count: role.replied,
      view: dashboardStageView("replied"),
    },
    {
      key: "interested",
      label: t`Interested`,
      count: role.interested,
      // The Emails page's Interested tab lists the people behind this number.
      view: "inbox",
      mail: "interested",
    },
    {
      key: "interview",
      label: t`Interviews`,
      count: interviews,
      view: "interview",
    },
  ] as const;
  return (
    <ol aria-label={t`Role progress`} className="flex flex-wrap items-center gap-1 text-sm">
      {stages.map((stage, index) => {
        const next = new URLSearchParams(params);
        next.set("view", stage.view);
        next.delete("detail");
        if ("mail" in stage) next.set("mail", stage.mail);
        else next.delete("mail");
        return (
          <li key={stage.key} className="flex items-center gap-1">
            {index ? (
              <ChevronRight size={14} aria-hidden className="text-muted-foreground" />
            ) : null}
            <Link
              to={`?${next}`}
              data-stage={stage.key}
              className="flex items-baseline gap-1.5 rounded-md px-2 py-1 text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring"
            >
              <span>{stage.label}</span>
              <span className="font-semibold text-foreground tabular-nums">
                {stage.count === null ? (
                  "—"
                ) : (
                  <CountUp
                    value={stage.count}
                    prefix={partial && stage.key !== "shortlisted" ? "≥" : ""}
                  />
                )}
              </span>
              {stage.count === null ? (
                <span className="sr-only">
                  <Trans>Unknown</Trans>
                </span>
              ) : null}
            </Link>
          </li>
        );
      })}
    </ol>
  );
}
