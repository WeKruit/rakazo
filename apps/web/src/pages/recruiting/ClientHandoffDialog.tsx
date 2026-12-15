import { Trans, useLingui } from "@lingui/react/macro";
import type { RecruitingClientHandoffRow } from "@rakazo/contracts";
import { clientHandoffCsv } from "@rakazo/core";
import {
  Button,
  Checkbox,
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Input,
  Textarea,
} from "@rakazo/ui-web";
import { useEffect, useId, useState } from "react";
import { rpc } from "../../lib/rpc";
import { TabLoading, TabNotice } from "./shared";

type Draft = Pick<RecruitingClientHandoffRow, "candidateKey" | "name"> & {
  row: RecruitingClientHandoffRow;
  why: string;
  toConfirm: string;
};

/** A `date` input value `days` from today, in the viewer's zone. */
const dayInput = (days: number) => {
  const date = new Date(Date.now() + days * 86_400_000);
  return new Date(date.getTime() - date.getTimezoneOffset() * 60_000).toISOString().slice(0, 10);
};
/** 9 am local on that day, as an ISO time. */
const morningOf = (day: string) => new Date(`${day}T09:00`).toISOString();

/**
 * Export for client: the role's saved reason and open requirements per person, edited by the
 * recruiter before download (the same rows the agent's forClient export posts). Marking it as sent
 * to the client adds two separate reminders: the client's feedback, and an update to each person.
 */
export function ClientHandoffDialog({
  roleId,
  candidateKeys,
  open,
  onOpenChange,
}: {
  roleId: string;
  candidateKeys: readonly string[];
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const { t } = useLingui();
  const [drafts, setDrafts] = useState<Draft[] | null>(null);
  const [roleTitle, setRoleTitle] = useState("");
  const [failed, setFailed] = useState(false);
  const [sent, setSent] = useState(false);
  const [clientBy, setClientBy] = useState(dayInput(3));
  const [candidateBy, setCandidateBy] = useState(dayInput(5));
  const [saving, setSaving] = useState(false);
  const sentId = useId();
  const keys = JSON.stringify(candidateKeys);
  useEffect(() => {
    if (!open) return;
    let live = true;
    setDrafts(null);
    setFailed(false);
    rpc.recruiting
      .clientHandoff({ roleId, candidateKeys: [...candidateKeys] })
      .then((result) => {
        if (!live) return;
        setRoleTitle(result.roleTitle);
        setDrafts(
          result.items.map((row) => ({
            candidateKey: row.candidateKey,
            name: row.name,
            row,
            why: row.whyRecommended ?? "",
            toConfirm: row.toConfirm.join("\n"),
          })),
        );
      })
      .catch(() => live && setFailed(true));
    return () => {
      live = false;
    };
  }, [open, roleId, keys]);

  const edit = (key: string, change: Partial<Pick<Draft, "why" | "toConfirm">>) =>
    setDrafts(
      (rows) =>
        rows?.map((row) => (row.candidateKey === key ? { ...row, ...change } : row)) ?? null,
    );

  const download = async () => {
    if (!drafts) return;
    setSaving(true);
    setFailed(false);
    try {
      if (sent) {
        const names = drafts.map((draft) => draft.name ?? t`Unnamed candidate`).join(", ");
        await rpc.recruiting.reminders.create({
          roleId,
          title: t`Get client feedback on ${names}`.slice(0, 200),
          dueAt: morningOf(clientBy),
          party: "client",
        });
        for (const draft of drafts) {
          const who = draft.name ?? t`the candidate`;
          await rpc.recruiting.reminders.create({
            roleId,
            candidateKey: `sourced:${draft.candidateKey}`,
            title: t`Update ${who} on the client's decision`.slice(0, 200),
            dueAt: morningOf(candidateBy),
            party: "candidate",
          });
        }
      }
      const csv = clientHandoffCsv(
        drafts.map((draft) => ({
          ...draft.row,
          whyRecommended: draft.why.trim() || null,
          toConfirm: draft.toConfirm
            .split("\n")
            .map((line) => line.trim())
            .filter(Boolean),
        })),
        [
          t`Name`,
          t`Current role`,
          t`Company`,
          t`Location`,
          t`LinkedIn`,
          t`Why recommended`,
          t`To confirm`,
          t`Evidence date`,
        ],
      );
      const url = URL.createObjectURL(new Blob([csv], { type: "text/csv;charset=utf-8" }));
      const link = document.createElement("a");
      link.href = url;
      link.download = `${roleTitle || "candidates"} - client.csv`;
      link.click();
      URL.revokeObjectURL(url);
      onOpenChange(false);
    } catch {
      setFailed(true);
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[85vh] overflow-y-auto sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle>
            <Trans>Export for client</Trans>
          </DialogTitle>
        </DialogHeader>
        {!drafts && !failed ? <TabLoading /> : null}
        {drafts?.map((draft) => (
          <section key={draft.candidateKey} className="space-y-1.5 border-b pb-3 text-sm">
            <p className="font-medium">
              {draft.name ?? t`Unnamed candidate`}
              {draft.row.title || draft.row.company ? (
                <span className="font-normal text-muted-foreground">
                  {" · "}
                  {[draft.row.title, draft.row.company].filter(Boolean).join(", ")}
                </span>
              ) : null}
            </p>
            <Textarea
              aria-label={t`Why recommended`}
              placeholder={t`Why recommended`}
              value={draft.why}
              maxLength={2000}
              onChange={(event) => edit(draft.candidateKey, { why: event.target.value })}
            />
            <Textarea
              aria-label={t`To confirm`}
              placeholder={t`To confirm (one per line)`}
              value={draft.toConfirm}
              maxLength={2000}
              onChange={(event) => edit(draft.candidateKey, { toConfirm: event.target.value })}
            />
          </section>
        ))}
        {drafts ? (
          <div className="space-y-2 text-sm">
            <label htmlFor={sentId} className="flex items-center gap-2">
              <Checkbox
                id={sentId}
                checked={sent}
                onCheckedChange={(checked) => setSent(Boolean(checked))}
              />
              <Trans>I'm sending these to the client: remind me</Trans>
            </label>
            {sent ? (
              <div className="grid grid-cols-[auto_minmax(0,12rem)] items-center gap-2 ps-6">
                <Trans>Client feedback by</Trans>
                <Input
                  type="date"
                  aria-label={t`Client feedback by`}
                  value={clientBy}
                  onChange={(event) => setClientBy(event.target.value)}
                />
                <Trans>Update the candidates by</Trans>
                <Input
                  type="date"
                  aria-label={t`Update the candidates by`}
                  value={candidateBy}
                  onChange={(event) => setCandidateBy(event.target.value)}
                />
              </div>
            ) : null}
          </div>
        ) : null}
        {failed ? (
          <TabNotice alert>
            <Trans>Could not prepare the export. Try again.</Trans>
          </TabNotice>
        ) : null}
        <DialogFooter>
          <Button variant="ghost" onClick={() => onOpenChange(false)}>
            <Trans>Cancel</Trans>
          </Button>
          <Button
            disabled={!drafts?.length || saving || (sent && (!clientBy || !candidateBy))}
            onClick={download}
          >
            <Trans>Download</Trans>
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
