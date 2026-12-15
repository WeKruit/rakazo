import { Trans, useLingui } from "@lingui/react/macro";
import type { StandingChoices } from "@rakazo/contracts";
import { Button } from "@rakazo/ui-web";
import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { rpc } from "../lib/rpc";
import { errorText } from "../lib/user-error";

/**
 * Every standing choice the recruiter made, from the one read the agent's standing_choices tool
 * also uses: don't-ask-again sends, routines and the preferences files (the account's and each
 * role's), each with the role it holds for. Approvals and routines are removed here; a
 * preferences file opens where it is edited (account Memory, or the role's memory).
 */
export function StandingChoicesSettings() {
  const { t } = useLingui();
  const [choices, setChoices] = useState<StandingChoices | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [removing, setRemoving] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    rpc.standingChoices
      .list()
      .then((read) => live && setChoices(read))
      .catch((err) => live && setError(errorText(err, t`Could not load standing choices`)));
    return () => {
      live = false;
    };
  }, [t]);

  async function remove(item: { id: string }) {
    setRemoving(item.id);
    setError(null);
    try {
      await rpc.standingChoices.remove({ id: item.id });
      setChoices((current) =>
        current
          ? {
              ...current,
              approvals: current.approvals.filter((row) => row.id !== item.id),
              schedules: current.schedules.filter((row) => row.id !== item.id),
            }
          : current,
      );
    } catch (err) {
      setError(errorText(err, t`Could not remove it`));
    } finally {
      setRemoving(null);
    }
  }

  const scope = (roleTitle: string | null) => roleTitle ?? t`All roles`;
  const rows = choices
    ? [
        ...choices.approvals.map((row) => ({
          item: { id: row.id },
          text:
            row.kind === "reply"
              ? t`Send replies without asking`
              : t`Send first emails without asking`,
          scope: scope(row.roleTitle),
        })),
        ...choices.schedules.map((row) => ({
          item: { id: row.id },
          text: row.active ? row.name : t`${row.name} (paused)`,
          scope: scope(row.roleTitle),
        })),
      ]
    : [];
  const empty = choices && !rows.length && !choices.preferences.length;
  // Shown only once the recruiter has made a standing choice, so it can be listed and removed.
  if (!error && (!choices || empty)) return null;

  return (
    <section
      className="rounded-xl border border-border px-4 py-4"
      data-testid="standing-choices-settings"
    >
      <h3 className="text-[15px] font-medium text-foreground">
        <Trans>Standing choices</Trans>
      </h3>
      {error ? <p className="mt-3 text-[13px] text-destructive">{error}</p> : null}
      {!choices && !error ? (
        <p className="mt-3 text-[13px] text-muted-foreground">
          <Trans>Loading…</Trans>
        </p>
      ) : null}
      {empty ? (
        <p className="mt-3 text-[13px] text-muted-foreground">
          <Trans>None yet.</Trans>
        </p>
      ) : null}
      {rows.length ? (
        <ul className="mt-3 space-y-2">
          {rows.map((row) => (
            <li
              key={row.item.id}
              className="flex items-center justify-between gap-3 rounded-lg border border-border px-3.5 py-2"
            >
              <span className="min-w-0 text-[13.5px] text-foreground/75">
                {row.text}
                <span className="ms-2 text-muted-foreground">{row.scope}</span>
              </span>
              <Button
                variant="ghost"
                size="sm"
                className="text-muted-foreground"
                disabled={removing === row.item.id}
                onClick={() => void remove(row.item)}
              >
                <Trans>Remove</Trans>
              </Button>
            </li>
          ))}
        </ul>
      ) : null}
      {choices?.preferences.map((file) => (
        <div
          key={file.groupId ?? "account"}
          className="mt-3 rounded-lg border border-border px-3.5 py-2"
        >
          <div className="flex items-center justify-between gap-3">
            <span className="text-[13.5px] text-foreground/75">
              <Trans>Preferences</Trans>
              <span className="ms-2 text-muted-foreground">{scope(file.roleTitle)}</span>
            </span>
            <Button
              variant="ghost"
              size="sm"
              className="text-muted-foreground"
              render={
                <Link
                  to={
                    file.roleId
                      ? `/app?view=roles&detail=${encodeURIComponent(file.roleId)}`
                      : { search: "?settings=memory" }
                  }
                />
              }
            >
              <Trans>Edit</Trans>
            </Button>
          </div>
          <p className="mt-1 whitespace-pre-wrap text-[13px] text-muted-foreground">
            {file.content}
          </p>
        </div>
      ))}
    </section>
  );
}
