import type { RecruitingCandidateSelection } from "@rakazo/contracts";
import { Trans, useLingui } from "@lingui/react/macro";
import { writeCsv } from "@rakazo/core";
import { Button } from "@rakazo/ui-web";
import type { ReactNode } from "react";
import { useState } from "react";
import { ClientHandoffDialog } from "./ClientHandoffDialog";
import type { RoleCandidate } from "./useRoleCandidates";

export function candidateSelection(roleId: string, chosen: readonly RoleCandidate[]): RecruitingCandidateSelection {
  return { roleId, candidateKeys: chosen.map(row => row.sourced?.candidateKey ?? row.key) };
}

/** The actions on the people the recruiter ticked in a role's table, shared by every list. */
export function SelectedCandidatesBar({
  chosen,
  roleId,
  roleTitle,
  onAskChat,
  onClear,
  children,
}: {
  chosen: readonly RoleCandidate[];
  roleId: string;
  roleTitle: string;
  onAskChat?: (message: string, selection?: RecruitingCandidateSelection) => void;
  onClear: () => void;
  children?: ReactNode;
}) {
  const { t } = useLingui();
  const [handoff, setHandoff] = useState(false);
  if (!chosen.length) return null;
  // The client hand-off covers the selected people the role's search saved.
  const sourced = chosen.flatMap((row) => (row.sourced ? [row.sourced] : []));
  const handoffRole =
    sourced.length === chosen.length && new Set(sourced.map((row) => row.roleId)).size === 1
      ? sourced[0]?.roleId
      : undefined;
  const names = chosen
    .map((row) => [row.name ?? row.email ?? t`Unnamed candidate`, row.linkedinUrl].filter(Boolean).join(" · "))
    .join("\n");
  const ask = (message: string) => onAskChat?.(`${roleTitle}\n${message}\n${names}`, candidateSelection(roleId, chosen));
  const exportSelected = () => {
    const csv = writeCsv([
      [t`Name`, t`Current role`, t`Company`, t`Location`, t`LinkedIn`],
      ...chosen.map((row) => [
        row.name,
        row.title,
        row.sourced?.company,
        row.location,
        row.linkedinUrl,
      ]),
    ]);
    const url = URL.createObjectURL(new Blob([csv], { type: "text/csv;charset=utf-8" }));
    const link = document.createElement("a");
    link.href = url;
    link.download = "selected-candidates.csv";
    link.click();
    URL.revokeObjectURL(url);
  };
  return (
    <div
      role="toolbar"
      aria-label={t`Selected candidates`}
      className="sticky top-0 z-30 flex flex-wrap items-center gap-2 rounded-lg border bg-card p-2"
    >
      <span className="text-sm">
        <Trans>{chosen.length} selected</Trans>
      </span>
      {children}
      <Button
        size="sm"
        variant="ghost"
        disabled={!onAskChat}
        onClick={() =>
          ask(
            t`Prepare the next email for each of these ${chosen.length} selected candidates using our saved evidence and playbook: a first email for anyone not emailed yet, and a reply in their existing thread for anyone we already wrote to or who replied. Find email addresses where we have none and do not invent one. Show me all of them on one card to confirm before anything is sent.`,
          )
        }
      >
        <Trans>Send email</Trans>
      </Button>
      <Button
        size="sm"
        variant="ghost"
        disabled={!onAskChat}
        onClick={() =>
          ask(t`Find people similar to these ${chosen.length} selected candidates for this role.`)
        }
      >
        <Trans>Find similar</Trans>
      </Button>
      <Button
        size="sm"
        variant="ghost"
        disabled={!onAskChat}
        onClick={() =>
          ask(
            t`Prepare a shortlist PDF I can send to the client for these ${chosen.length} selected candidates: each person's name, current title and company, location, LinkedIn and two lines on why they fit. Leave out grades, contact details and costs.`,
          )
        }
      >
        <Trans>Shortlist for client</Trans>
      </Button>
      <Button size="sm" variant="ghost" onClick={exportSelected}>
        <Trans>Export selected</Trans>
      </Button>
      {handoffRole ? (
        <>
          <Button size="sm" variant="ghost" onClick={() => setHandoff(true)}>
            <Trans>Export for client</Trans>
          </Button>
          <ClientHandoffDialog
            roleId={handoffRole}
            candidateKeys={sourced.slice(0, 50).map((row) => row.candidateKey)}
            open={handoff}
            onOpenChange={setHandoff}
          />
        </>
      ) : null}
      <Button
        size="sm"
        variant="ghost"
        disabled={!onAskChat}
        onClick={() =>
          ask(
            t`Help me change the status of only these ${chosen.length} selected candidates. Ask which status I want.`,
          )
        }
      >
        <Trans>Change status</Trans>
      </Button>
      <Button size="sm" variant="ghost" onClick={onClear}>
        <Trans>Clear selection</Trans>
      </Button>
    </div>
  );
}
