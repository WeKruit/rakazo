import { Trans, useLingui } from "@lingui/react/macro";
import type { SignupQueue } from "@rakazo/contracts/auth";
import { Button } from "@rakazo/ui-web";
import { useEffect, useState } from "react";
import { Link } from "react-router-dom";

type Status = "pending" | "approved" | "declined";
type Action = Exclude<Status, "pending"> | "notify";

export default function WaitlistReview() {
  const { t } = useLingui();
  const [status, setStatus] = useState<Status>("pending");
  const [page, setPage] = useState<SignupQueue | null>(null);
  const [cursors, setCursors] = useState<string[]>([]);
  const [revision, refresh] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");
  const [confirm, setConfirm] = useState<{ id: string; action: Action } | null>(null);
  const labels = { pending: t`Pending`, approved: t`Approved`, declined: t`Declined` };
  const actions = { approved: t`Approve`, declined: t`Decline`, notify: t`Send approval email` };
  const cursor = cursors.at(-1);
  useEffect(() => {
    const controller = new AbortController();
    setError("");
    setPage(null);
    setConfirm(null);
    async function load() {
      try {
        const query = new URLSearchParams({ status, ...(cursor ? { cursor } : {}) });
        const response = await fetch(`/api/auth/waitlist?${query}`, {
          signal: AbortSignal.any([controller.signal, AbortSignal.timeout(12000)]),
        });
        if (!response.ok) {
          if (!controller.signal.aborted) setError(response.status === 403 ? "denied" : "failed");
          return;
        }
        const { signupQueue } = await import("@rakazo/contracts/auth");
        const queue = signupQueue.parse(await response.json());
        if (controller.signal.aborted) return;
        if (!queue.items.length && cursor) setCursors((prev) => prev.slice(0, -1));
        else setPage(queue);
      } catch {
        if (!controller.signal.aborted) setError("failed");
      }
    }
    void load();
    return () => controller.abort();
  }, [status, cursor, revision]);

  async function decide(id: string, action: Action) {
    setBusy(true);
    setConfirm(null);
    setMessage("");
    try {
      const result = await fetch("/api/auth/waitlist/review", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ id, action }),
        signal: AbortSignal.timeout(20000),
      });
      if (!result.ok) {
        setMessage(
          result.status === 409
            ? t`This request has already been handled or is in progress.`
            : result.status === 502
              ? t`Delivery failed. Approval is saved. Try sending again.`
              : t`Couldn’t complete this action. Check the list and retry.`,
        );
      } else {
        setMessage(
          action === "approved"
            ? t`Access approved. Open Approved to send the invitation.`
            : action === "declined"
              ? t`Request declined.`
              : t`Approval email sent.`,
        );
      }
    } catch {
      setMessage(t`Connection lost. Check the list before trying again.`);
    } finally {
      setPage(null);
      setBusy(false);
      refresh((v) => v + 1);
    }
  }
  return (
    <main className="h-full overflow-y-auto bg-background text-foreground">
      <div className="mx-auto max-w-3xl px-5 py-9">
        <Link className="text-sm text-muted-foreground hover:underline" to="/app">
          <Trans>Back to workspace</Trans>
        </Link>
        <h1 className="my-6 text-3xl font-medium">
          <Trans>Registration waitlist</Trans>
        </h1>
        <div className="flex flex-wrap gap-1 border-b pb-3">
          {(["pending", "approved", "declined"] as const).map((key) => (
            <Button
              key={key}
              disabled={busy}
              variant={status === key ? "secondary" : "ghost"}
              aria-pressed={status === key}
              onClick={() => {
                setMessage("");
                setPage(null);
                setStatus(key);
                setCursors([]);
                refresh((v) => v + 1);
              }}
            >
              {labels[key]}
            </Button>
          ))}
          <Button
            disabled={busy}
            className="ml-auto"
            variant="ghost"
            onClick={() => {
              setMessage("");
              refresh((v) => v + 1);
            }}
          >
            <Trans>Refresh</Trans>
          </Button>
        </div>
        {message ? (
          <p role="status" className="my-4 rounded-lg bg-muted p-3 text-sm">
            {message}
          </p>
        ) : null}
        {error ? (
          <p role="alert" className="mt-6 text-destructive">
            {error === "denied" ? (
              <Trans>Only verified WeKruit staff can review requests.</Trans>
            ) : (
              <Trans>Couldn’t load requests. Try again.</Trans>
            )}
          </p>
        ) : !page ? (
          <p className="mt-6" role="status">
            <Trans>Loading…</Trans>
          </p>
        ) : (
          <>
            {!page.items.length ? (
              <p className="mt-8 text-muted-foreground">
                <Trans>No requests here.</Trans>
              </p>
            ) : null}
            <ul className="divide-y">
              {page.items.map((item) => (
                <li
                  key={item.id}
                  className="flex flex-wrap items-center justify-between gap-3 py-5"
                >
                  <div className="min-w-0 [overflow-wrap:anywhere]">
                    <p className="font-medium">
                      {item.name} · {item.company}
                    </p>
                    <p className="text-sm">{item.email}</p>
                    <p className="mt-1 text-xs text-muted-foreground">
                      {item.reviewedAt ? (
                        <Trans>Reviewed {new Date(item.reviewedAt).toLocaleString()}</Trans>
                      ) : (
                        <Trans>Requested {new Date(item.createdAt).toLocaleString()}</Trans>
                      )}
                    </p>
                  </div>
                  {confirm?.id === item.id ? (
                    <div className="flex flex-wrap items-center gap-2">
                      <Button disabled={busy} variant="outline" onClick={() => setConfirm(null)}>
                        <Trans>Cancel</Trans>
                      </Button>
                      <Button disabled={busy} onClick={() => void decide(item.id, confirm.action)}>
                        <Trans>Confirm</Trans> · {actions[confirm.action]}
                      </Button>
                    </div>
                  ) : status === "pending" ? (
                    <div className="flex gap-2">
                      <Button
                        disabled={busy}
                        variant="outline"
                        onClick={() => setConfirm({ id: item.id, action: "declined" })}
                      >
                        {actions.declined}
                      </Button>
                      <Button
                        disabled={busy}
                        onClick={() => setConfirm({ id: item.id, action: "approved" })}
                      >
                        {actions.approved}
                      </Button>
                    </div>
                  ) : status === "approved" ? (
                    item.notifiedAt ? (
                      <span className="text-sm">
                        <Trans>Approval email sent</Trans>
                      </span>
                    ) : page.canNotify ? (
                      <Button
                        disabled={busy}
                        variant="outline"
                        onClick={() => setConfirm({ id: item.id, action: "notify" })}
                      >
                        {actions.notify}
                      </Button>
                    ) : (
                      <Button
                        variant="outline"
                        onClick={() =>
                          void navigator.clipboard
                            .writeText(new URL("/sign-up?approved=1", location.origin).href)
                            .then(
                              () => setMessage(t`Sign-up link copied.`),
                              () => setMessage(t`Couldn’t copy the link.`),
                            )
                        }
                      >
                        <Trans>Copy sign-up link</Trans>
                      </Button>
                    )
                  ) : null}
                </li>
              ))}
            </ul>
            <div className="mt-4 flex justify-between">
              {cursor ? (
                <Button
                  disabled={busy}
                  variant="outline"
                  onClick={() => setCursors((prev) => prev.slice(0, -1))}
                >
                  <Trans>Previous</Trans>
                </Button>
              ) : null}
              {page.next ? (
                <Button
                  disabled={busy}
                  className="ml-auto"
                  variant="outline"
                  onClick={() => setCursors([...cursors, page.next!])}
                >
                  <Trans>Next</Trans>
                </Button>
              ) : null}
            </div>
          </>
        )}
      </div>
    </main>
  );
}
