import { Trans, useLingui } from "@lingui/react/macro";
import type { MailboxPurchaseStatus } from "@rakazo/contracts";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  Button,
  Skeleton,
  Spinner,
  toast,
} from "@rakazo/ui-web";
import { Minus, Plus } from "lucide-react";
import { useCallback, useEffect, useId, useRef, useState } from "react";
import { formatBillingPrice } from "../lib/billing";
import { rpc } from "../lib/rpc";

const MAX_MAILBOXES = 100;
const RETURN_PARAM = "purchase";

/** Extra sending addresses the account pays for, on top of the plan's own (mailbox-purchase.md). */
export function MailboxPurchase({ onChanged }: { onChanged?: () => void }) {
  const { t, i18n } = useLingui();
  const labelId = useId();
  const [status, setStatus] = useState<MailboxPurchaseStatus | null | undefined>(undefined);
  const [quantity, setQuantity] = useState(1);
  const [pending, setPending] = useState<"buy" | "manage" | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Read on first load only: a new callback or locale must not fetch again and reset the stepper.
  const returnNotice = useRef({
    onChanged,
    paid: t`Payment received. Your sending addresses are ready.`,
  });

  const load = useCallback(async () => {
    const next = await rpc.billing.mailboxes();
    setStatus(next);
    setQuantity(next.quantity > 0 ? next.quantity : 1);
    return next;
  }, []);

  useEffect(() => {
    let active = true;
    const url = new URL(window.location.href);
    const returned = url.searchParams.get(RETURN_PARAM) === "mailboxes";
    if (returned) {
      url.searchParams.delete(RETURN_PARAM);
      window.history.replaceState(window.history.state, "", url);
    }
    load()
      .then(() => {
        if (!active || !returned) return;
        toast.success(returnNotice.current.paid);
        returnNotice.current.onChanged?.();
      })
      .catch(() => {
        if (active) setStatus(null);
      });
    return () => {
      active = false;
    };
  }, [load]);

  if (status === undefined) {
    return <Skeleton data-testid="mailbox-purchase-loading" className="h-16 w-full" />;
  }
  if (!status?.enabled || !status.price) return null;

  const subscribed = status.quantity > 0 && status.state !== "canceled";
  const changed = quantity !== status.quantity;
  const locale = i18n.locale || "en";
  const price = formatBillingPrice(status.price, locale);
  const total = formatBillingPrice(
    { ...status.price, amount: status.price.amount * quantity },
    locale,
  );

  async function buy() {
    if (pending) return;
    setPending("buy");
    setError(null);
    try {
      const { url } = await rpc.billing.buyMailboxes({ quantity });
      if (url) {
        window.location.assign(url);
        return;
      }
      await load();
      toast.success(t`Sending addresses updated`);
      onChanged?.();
      setPending(null);
    } catch {
      setError(t`Could not change your sending addresses. Nothing was charged.`);
      setPending(null);
    }
  }

  async function manage() {
    if (pending) return;
    setPending("manage");
    setError(null);
    try {
      const { url } = await rpc.billing.manageMailboxes();
      if (url) window.location.assign(url);
      else setPending(null);
    } catch {
      setError(t`Could not open payment details`);
      setPending(null);
    }
  }

  return (
    <div data-testid="mailbox-purchase" className="space-y-3 border-t border-border pt-4">
      <div className="space-y-0.5">
        <p id={labelId} className="text-[13px] font-medium text-foreground">
          <Trans>Extra sending addresses</Trans>
        </p>
        <p className="text-[12.5px] text-foreground/70">
          {subscribed ? (
            status.cancelAtPeriodEnd && status.currentPeriodEndsAt ? (
              <Trans>
                {status.quantity} paid · ends{" "}
                {i18n.date(status.currentPeriodEndsAt, { dateStyle: "medium" })}
              </Trans>
            ) : (
              <Trans>
                {status.quantity} paid · {price} each per month
              </Trans>
            )
          ) : (
            <Trans>{price} each per month. Ready to send as soon as you pay.</Trans>
          )}
        </p>
      </div>
      <div className="flex flex-wrap items-center gap-3">
        <fieldset aria-labelledby={labelId} className="flex items-center gap-1">
          <Button
            variant="outline"
            size="icon-sm"
            aria-label={t`Fewer`}
            disabled={!!pending || quantity <= 1}
            onClick={() => setQuantity((n) => n - 1)}
          >
            <Minus />
          </Button>
          <output aria-live="polite" className="w-8 text-center text-[13px] tabular-nums">
            {quantity}
          </output>
          <Button
            variant="outline"
            size="icon-sm"
            aria-label={t`More`}
            disabled={!!pending || quantity >= MAX_MAILBOXES}
            onClick={() => setQuantity((n) => n + 1)}
          >
            <Plus />
          </Button>
        </fieldset>
        <span className="text-[12.5px] tabular-nums text-foreground/70">
          <Trans>Total {total} per month</Trans>
        </span>
        <div className="ml-auto flex items-center gap-2">
          {status.hasCustomer ? (
            <Button variant="ghost" size="sm" disabled={!!pending} onClick={() => void manage()}>
              {pending === "manage" ? <Spinner /> : null}
              <Trans>Payment details</Trans>
            </Button>
          ) : null}
          {subscribed ? (
            <Button size="sm" disabled={!!pending || !changed} onClick={() => setConfirming(true)}>
              {pending === "buy" ? <Spinner /> : null}
              <Trans>Change</Trans>
            </Button>
          ) : (
            <Button size="sm" disabled={!!pending} onClick={() => void buy()}>
              {pending === "buy" ? <Spinner /> : null}
              <Trans>Continue to payment</Trans>
            </Button>
          )}
        </div>
      </div>
      {error ? (
        <p role="alert" className="text-[12.5px] text-destructive">
          {error}
        </p>
      ) : null}
      <AlertDialog open={confirming} onOpenChange={setConfirming}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              <Trans>Change to {quantity} sending addresses?</Trans>
            </AlertDialogTitle>
            <AlertDialogDescription>
              <Trans>
                Your monthly total becomes {total}. This month is adjusted for the days left.
              </Trans>
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>
              <Trans>Cancel</Trans>
            </AlertDialogCancel>
            <AlertDialogAction
              onClick={() => {
                setConfirming(false);
                void buy();
              }}
            >
              <Trans>Confirm</Trans>
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
