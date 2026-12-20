import { Trans, useLingui } from "@lingui/react/macro";
import type { AgentSkillRoleScope, RecruitingAccountViewOutput } from "@rakazo/contracts";
import { Button, Skeleton } from "@rakazo/ui-web";
import { useId, useState } from "react";
import { rpc } from "../../shared/rpc";
import { useKeyedRead } from "../recruiting/shared";

export function SkillAssignments({
  scope,
  enabled,
  disabled,
  onScope,
  onEnabled,
}: {
  scope: AgentSkillRoleScope;
  enabled: boolean;
  disabled: boolean;
  onScope: (scope: AgentSkillRoleScope) => void;
  onEnabled: (enabled: boolean) => void;
}) {
  const { t } = useLingui();
  const [retry, setRetry] = useState(0);
  // The account's roles through the shared keyed read once roles are being chosen.
  const read = useKeyedRead<RecruitingAccountViewOutput["roles"]>(
    scope.kind === "selected" ? "skill-assignment-roles" : null,
    async (signal) =>
      (await rpc.recruiting.accountView({ view: "roles", limit: 1 }, { signal })).roles,
    {},
    retry,
  );
  const roles = read.data;
  const failed = read.failed;
  const groupName = useId();
  const labelClass = "flex items-center gap-2 text-sm";
  return (
    <fieldset className="my-3 space-y-2" disabled={disabled}>
      <legend className="mb-1 text-sm font-medium">
        <Trans>Available in</Trans>
      </legend>
      <label className={labelClass}>
        <input
          type="radio"
          name={groupName}
          checked={scope.kind === "all"}
          onChange={() => onScope({ kind: "all" })}
        />
        <Trans>All current and future roles</Trans>
      </label>
      <label className={labelClass}>
        <input
          type="radio"
          name={groupName}
          checked={scope.kind === "selected"}
          onChange={() => onScope({ kind: "selected", roleIds: [] })}
        />
        <Trans>Selected roles</Trans>
      </label>
      {scope.kind === "selected" && (
        <div className="ms-5 max-h-44 space-y-1 overflow-y-auto">
          {failed ? (
            <Button variant="ghost" type="button" onClick={() => setRetry((n) => n + 1)}>
              <Trans>Retry</Trans>
            </Button>
          ) : !roles ? (
            <Skeleton className="h-6 w-full" />
          ) : (
            <>
              {!roles.length && (
                <p className="text-sm text-muted-foreground">
                  <Trans>No roles yet</Trans>
                </p>
              )}
              {[
                ...roles.map((role) => ({ id: role.id, title: role.title })),
                ...scope.roleIds
                  .filter((id) => !roles.some((role) => role.id === id))
                  .map((id) => ({ id, title: t`Unavailable role` })),
              ].map((role) => (
                <label className={labelClass} key={role.id}>
                  <input
                    type="checkbox"
                    checked={scope.roleIds.includes(role.id)}
                    onChange={(e) =>
                      onScope({
                        kind: "selected",
                        roleIds: e.target.checked
                          ? [...scope.roleIds, role.id]
                          : scope.roleIds.filter((id) => id !== role.id),
                      })
                    }
                  />
                  {role.title}
                </label>
              ))}
            </>
          )}
        </div>
      )}
      <label className={labelClass}>
        <input type="checkbox" checked={enabled} onChange={(e) => onEnabled(e.target.checked)} />
        <Trans>Enabled</Trans>
      </label>
    </fieldset>
  );
}
