import { Trans, useLingui } from "@lingui/react/macro";
import type { Bot, Group, Routine, ThinkingLevel } from "@rakazo/contracts";
import { cronFromPreset, parseModelOptionKey } from "@rakazo/core";
import { Button, NativeSelect, NativeSelectOption } from "@rakazo/ui-web";
import { useEffect, useRef, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { localTimezone } from "../../shared/local-timezone";
import { rpc } from "../../shared/rpc";
import { RoutineEditor } from "../routines/RoutineEditor";
import {
  draftFromRoutine,
  emptyRoutineDraft,
  RoutineListHeader,
  RoutineListRow,
  routineNeedsOneShotArm,
  routineOptionInput,
} from "../routines/RoutineList";
import { RetryNotice } from "./RetryNotice";
import { TabLoading, useKeyedRead } from "./shared";

/** Native routines target the selected conversation; the existing scheduler owns execution. */
export function RecruitingRoutines({
  accountKey,
  groups,
  bots,
}: {
  accountKey: string;
  groups: readonly Group[];
  bots: readonly Bot[];
}) {
  const { t } = useLingui();
  const global = groups.find((group) => group.id.startsWith("recruiting-global-"));
  const [params, setParams] = useSearchParams();
  const selected = params.get("role") ?? "all";
  const [reload, setReload] = useState(0);
  const pageKey = JSON.stringify([accountKey, selected]);
  const [pagination, setPagination] = useState<{ key: string; cursor: string }>();
  const cursor = pagination?.key === pageKey ? pagination.cursor : undefined;
  // The routines page through the shared keyed read; a save revalidates it in place.
  const read = useKeyedRead(
    JSON.stringify([pageKey, cursor]),
    () =>
      rpc.recruiting.accountView({
        view: "routines",
        ...(selected === "all" ? {} : { roleId: selected }),
        cursor,
        limit: 20,
      }),
    {},
    reload,
  );
  const page = read.data;
  // The role picker keeps this account's last roles while another selection is read.
  const lastRoles = useRef<{ accountKey: string; roles: NonNullable<typeof page>["roles"] }>(
    undefined,
  );
  if (page) lastRoles.current = { accountKey, roles: page.roles };
  const roles = lastRoles.current?.accountKey === accountKey ? lastRoles.current.roles : [];
  const target =
    selected === "all"
      ? global
      : groups.find((group) => group.id === roles.find((role) => role.id === selected)?.groupId);
  const targetBotId = target?.members.find((member) => member.name === "Main")?.botId;
  const items = page?.routines ?? [];
  const [editing, setEditing] = useState<Routine | null>(null);
  const botId = editing?.botId ?? targetBotId;
  const [draft, setDraft] = useState(emptyRoutineDraft);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [secret, setSecret] = useState<string | null>(null);
  const bot = bots.find((item) => item.id === botId);
  const ensureWebhook = async () => {
    if (botId && !bot?.webhookConfigured && !secret) {
      const result = await rpc.bots.rotateWebhookSecret({ botId });
      setSecret(result.secret);
    }
  };
  const [error, setError] = useState<string | null>(null);
  const loading = read.loading;
  const failed = read.failed;
  useEffect(() => {
    setOpen(false);
    setSecret(null);
  }, [accountKey, selected, cursor, reload]);
  const mutate = async (action: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    try {
      await action();
      setReload((value) => value + 1);
    } catch {
      setError(t`Could not save routine`);
    } finally {
      setBusy(false);
    }
  };
  const save = async () => {
    if (!botId || !target) return;
    if (!draft.name.trim() || !draft.prompt.trim()) {
      setError(t`Add a name and prompt.`);
      return;
    }
    const model = draft.modelKey ? parseModelOptionKey(draft.modelKey) : null;
    const crons = draft.schedules.map(cronFromPreset);
    const fields = {
      name: draft.name,
      prompt: draft.prompt,
      crons,
      active: draft.active,
      notify: draft.notify,
      ...routineOptionInput(draft, editing),
      webhookEnabled: draft.webhookEnabled,
      githubEnabled: draft.githubEnabled,
      messageProvider: draft.messageProvider,
      modelProvider: model?.provider ?? null,
      modelId: model?.modelId ?? null,
      thinkingLevel: (model && draft.thinkingLevel
        ? draft.thinkingLevel
        : null) as ThinkingLevel | null,
    };
    let runAt: string | undefined;
    if (editing && draft.active && routineNeedsOneShotArm(editing, crons)) {
      const at = new Date(draft.runAtLocal);
      if (!Number.isFinite(at.getTime()) || at.getTime() <= Date.now()) {
        setError(t`Run time must be in the future.`);
        return;
      }
      runAt = at.toISOString();
    }
    await mutate(async () => {
      if (draft.webhookEnabled || draft.githubEnabled) await ensureWebhook();
      return editing
        ? rpc.routines.update({ routineId: editing.id, ...fields, ...(runAt ? { runAt } : {}) })
        : rpc.routines.create({
            botId,
            threadId: target.threadId,
            ...fields,
            timezone: localTimezone(),
          });
    });
  };
  return (
    <section className="max-w-3xl space-y-3">
      <NativeSelect
        aria-label={t`Routine conversation`}
        value={selected}
        onChange={(event) => {
          const next = new URLSearchParams(params);
          next.set("role", event.target.value);
          setParams(next);
        }}
      >
        <NativeSelectOption value="all">{t`All roles`}</NativeSelectOption>
        {roles.map((role) => (
          <NativeSelectOption key={role.id} value={role.id}>
            {role.title}
          </NativeSelectOption>
        ))}
      </NativeSelect>
      {error && !open ? (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      ) : null}
      {page && !target ? (
        <p>
          <Trans>No conversation yet.</Trans>
        </p>
      ) : null}
      {loading ? <TabLoading /> : null}
      {failed ? (
        <RetryNotice onRetry={() => setReload((value) => value + 1)}>
          <Trans>Could not load routines.</Trans>
        </RetryNotice>
      ) : null}
      {open ? (
        <RoutineEditor
          draft={draft}
          onChange={setDraft}
          editing={editing}
          timezone={editing?.timezone ?? localTimezone()}
          webhook={{
            path: `/api/v1/bots/${botId}/webhook`,
            secret,
            configured: Boolean(bot?.webhookConfigured || secret),
          }}
          githubPath={`/api/v1/bots/${botId}/github`}
          messageProviders={[]}
          saving={busy}
          running={busy}
          error={error}
          onBack={() => setOpen(false)}
          onClose={() => setOpen(false)}
          onSave={() => void save()}
          onTestRun={() => {
            if (editing) void mutate(() => rpc.routines.testRun({ routineId: editing.id }));
          }}
          onDelete={() => {
            if (editing) void mutate(() => rpc.routines.remove({ routineId: editing.id }));
          }}
          onEnsureWebhook={ensureWebhook}
        />
      ) : (
        <>
          {target && page ? (
            <RoutineListHeader
              onCreate={() => {
                setSecret(null);
                setEditing(null);
                setDraft(emptyRoutineDraft());
                setError(null);
                setOpen(true);
              }}
            />
          ) : null}
          {items.map((routine) => (
            <div key={routine.id} className="rounded-lg border border-border p-2">
              {selected === "all" ? (
                <p className="px-2.5 pt-2 text-xs text-muted-foreground">
                  {groups.find((group) => group.threadId === routine.threadId)?.name}
                </p>
              ) : null}
              <RoutineListRow
                routine={routine}
                running={false}
                onOpen={() => {
                  setSecret(null);
                  setEditing(routine);
                  setDraft(draftFromRoutine(routine));
                  setError(null);
                  setOpen(true);
                }}
                onStop={() => {}}
              />
              <Button
                variant="ghost"
                size="sm"
                disabled={busy}
                onClick={() =>
                  mutate(() =>
                    rpc.routines.update({ routineId: routine.id, active: !routine.active }),
                  )
                }
              >
                {routine.active ? <Trans>Pause</Trans> : <Trans>Resume</Trans>}
              </Button>
              <Button
                variant="ghost"
                size="sm"
                disabled={busy}
                onClick={() => mutate(() => rpc.routines.testRun({ routineId: routine.id }))}
              >
                <Trans>Run now</Trans>
              </Button>
            </div>
          ))}
          {page?.nextCursor ? (
            <Button
              variant="outline"
              onClick={() => setPagination({ key: pageKey, cursor: page.nextCursor! })}
            >
              <Trans>Next page</Trans>
            </Button>
          ) : null}
        </>
      )}
    </section>
  );
}
