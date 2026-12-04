import { Trans, useLingui } from "@lingui/react/macro";
import type { AgentSkillRoleScope, RecruitingAccountViewOutput } from "@rakazo/contracts";
import { Button, Skeleton } from "@rakazo/ui-web";
import { useEffect, useId, useState } from "react";
import { rpc } from "../lib/rpc";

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
  const [roles, setRoles] = useState<RecruitingAccountViewOutput["roles"]>();
  const [failed, setFailed] = useState(false);
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    if (scope.kind !== "selected") return;
    const abort = new AbortController();
    setFailed(false);
    void rpc.recruiting
      .accountView({ view: "roles", limit: 1 }, { signal: abort.signal })
      .then((page) => {
        if (!abort.signal.aborted) setRoles(page.roles);
      })
      .catch(() => {
        if (!abort.signal.aborted) setFailed(true);
      });
    return () => abort.abort();
  }, [scope.kind, retry]);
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
