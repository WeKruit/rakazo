import { Trans } from "@lingui/react/macro";
import type { CandidateContactInput, CandidateContactOutput } from "@rakazo/contracts";
import { Button } from "@rakazo/ui-web";
import { useState } from "react";
import { rpc } from "../../shared/rpc";
import { useKeyedRead } from "./shared";

/**
 * "Don't contact again" for one person of the role: the same stop the agent makes, taken back with
 * "Allow contact again". Separate from pausing or stopping consideration, which are about the role,
 * not about email. Shown only for a person the role holds an address for.
 */
export function CandidateContactStop(props: {
  target: { botId: string } | { groupId: string };
  roleId: string;
  candidateKey: string;
}) {
  const [pending, setPending] = useState(false);
  const [failed, setFailed] = useState(false);
  const { target, roleId, candidateKey } = props;
  const key = JSON.stringify([target, roleId, candidateKey]);
  const read = useKeyedRead<CandidateContactOutput>(`candidate-contact:${key}`, () =>
    rpc.recruiting.candidateContact({
      ...target,
      command: { roleId, candidateKey, action: "read" },
    }),
  );
  const state = read.data;
  // The server's reply to a change is the updated contact state.
  const setState = read.set;
  if (!state?.addresses.length) return null;
  const change = (action: CandidateContactInput["action"]) => {
    setPending(true);
    setFailed(false);
    rpc.recruiting
      .candidateContact({ ...target, command: { roleId, candidateKey, action } })
      .then(setState)
      .catch(() => setFailed(true))
      .finally(() => setPending(false));
  };
  return (
    <div className="flex flex-wrap items-center gap-2 text-sm">
      <ul aria-live="polite" className="min-w-0 text-muted-foreground">
        {state.addresses.map(address => (
          <li className="break-all" key={address}>
            {address} · {state.stoppedAddresses.includes(address) ? (
              <Trans>New email from this account is blocked.</Trans>
            ) : state.roleStoppedAddresses?.includes(address) ? (
              <Trans>Outreach stopped for this role.</Trans>
            ) : (
              <Trans>Email contact allowed</Trans>
            )}
          </li>
        ))}
      </ul>
      {!state.stopped && state.stoppedAddresses.length === state.addresses.length ? (
        <span role="status">
          <Trans>We couldn't confirm that all queued emails were canceled.</Trans>
        </span>
      ) : null}
      {!state.stopped ? (
        <Button size="sm" variant="outline" disabled={pending} onClick={() => change("stop")}>
          <Trans>Don't contact again</Trans>
        </Button>
      ) : null}
      {state.stoppedAddresses.length ? (
        <Button size="sm" variant="outline" disabled={pending} onClick={() => change("allow_again")}>
          <Trans>Allow contact again</Trans>
        </Button>
      ) : null}
      {failed ? (
        <span role="alert" className="text-destructive">
          <Trans>Could not change this. Try again.</Trans>
        </span>
      ) : null}
    </div>
  );
}
