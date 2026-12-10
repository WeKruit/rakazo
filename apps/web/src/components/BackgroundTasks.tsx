import { Trans, useLingui } from "@lingui/react/macro";
import type { ThreadBackgroundTask } from "@rakazo/contracts";
import { Button, Dialog, DialogClose, DialogContent, DialogTitle } from "@rakazo/ui-web";
import { useState } from "react";
import type { ArtifactTarget } from "../lib/artifact-open";
import { rpc } from "../lib/rpc";
import { useKeyedRead } from "../pages/recruiting/shared";
import { backgroundTaskTime } from "./background-task-time";

export function BackgroundTasks({
  target,
  onClose,
}: {
  target: ArtifactTarget;
  onClose: () => void;
}) {
  const { t } = useLingui();
  const [cancelFailed, setCancelFailed] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  // The thread's background tasks through the shared keyed read; Retry reads them again.
  const read = useKeyedRead(
    JSON.stringify(target),
    (signal) => rpc.threads.backgroundTasks(target, { signal }),
    {},
    attempt,
  );
  const tasks = read.data ?? null;
  const failed = read.failed || cancelFailed;
  const cancel = async (task: ThreadBackgroundTask) => {
    setBusy(task.id);
    setCancelFailed(false);
    try {
      await rpc.threads.cancelTask({ ...target, id: task.id, kind: task.kind });
      read.set(await rpc.threads.backgroundTasks(target));
    } catch {
      setCancelFailed(true);
    } finally {
      setBusy(null);
    }
  };
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent data-testid="background-tasks">
        <DialogTitle>
          <Trans>Background tasks</Trans>
        </DialogTitle>
        {failed ? (
          <div className="flex items-center gap-2" role="alert">
            <Trans>Could not update tasks.</Trans>
            <Button
              variant="outline"
              size="sm"
              onClick={() => {
                setCancelFailed(false);
                setAttempt((value) => value + 1);
              }}
            >
              <Trans>Retry</Trans>
            </Button>
          </div>
        ) : null}
        {tasks === null ? (
          <p role="status">
            <Trans>Loading…</Trans>
          </p>
        ) : tasks.length === 0 ? (
          <p>
            <Trans>No background tasks.</Trans>
          </p>
        ) : (
          <ul className="space-y-2">
            {tasks.map((task) => {
              const time = backgroundTaskTime(task);
              return (
                <li key={task.id} className="flex items-center justify-between gap-3">
                  <span className="flex min-w-0 flex-col">
                    <span className="line-clamp-2 break-words">
                      {task.description ??
                        (task.kind === "agent_run"
                          ? t`Finding candidates`
                          : task.kind === "run"
                            ? t`Background task`
                            : t`Delegated task`)}
                    </span>
                    {time ? <span className="text-muted-foreground text-xs">{time}</span> : null}
                  </span>
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={busy !== null || task.status === "cancelling"}
                    onClick={() => void cancel(task)}
                  >
                    {task.status === "cancelling"
                      ? t`Cancelling…`
                      : task.kind === "agent_run"
                        ? t`Stop following`
                        : t`Cancel task`}
                  </Button>
                </li>
              );
            })}
          </ul>
        )}
        <DialogClose aria-label={t`Close`} render={<Button variant="ghost" size="sm" />}>
          <Trans>Close</Trans>
        </DialogClose>
      </DialogContent>
    </Dialog>
  );
}
