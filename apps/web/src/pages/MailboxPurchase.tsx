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
import { formatBillingPrice, formatMoney, MAILBOX_PURCHASE_OPEN } from "../lib/billing";
import { rpc } from "../lib/rpc";

const MAX_PACKS = 20;
const RETURN_PARAM = "purchase";

/**
 * Extra sending addresses the account pays for, on top of the plan's own (mailbox-purchase.md):
 * packs of addresses on one new domain each. Fewer packs go through payment details.
 */
export function MailboxPurchase({ onChanged }: { onChanged?: () => void }) {
  const { t, i18n } = useLingui();
  const labelId = useId();
  const [status, setStatus] = useState<MailboxPurchaseStatus | null | undefined>(undefined);
  const [packs, setPacks] = useState(1);
  const [pending, setPending] = useState<"buy" | "manage" | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Read on first load only: a new callback or locale must not fetch again and reset the stepper.
  const returnNotice = useRef({
    onChanged,
    paid: t`Payment received. Your new sending addresses are being set up.`,
  });

  const load = useCallback(async () => {
    const next = await rpc.billing.mailboxes();
    setStatus(next);
    setPacks(Math.min(next.packs + 1, MAX_PACKS));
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
  if (!status) return null;
  const open = status.enabled && status.price !== null;
  if (MAILBOX_PURCHASE_OPEN && !open) return null;
  const closed = !MAILBOX_PURCHASE_OPEN || !open;

  const subscribed = status.packs > 0 && status.state !== "canceled";
  const owned = subscribed ? status.packs : 0;
  const added = packs - owned;
  const addresses = packs * status.mailboxesPerPack;
  const addedAddresses = added * status.mailboxesPerPack;
  const perPack = status.mailboxesPerPack;
  const locale = i18n.locale || "en";
  const price = status.price ? formatBillingPrice(status.price, locale) : null;
  const total = status.price
    ? formatBillingPrice({ ...status.price, amount: status.price.amount * packs }, locale)
    : null;
  const setup = status.setupPrice ? formatMoney(status.setupPrice, locale) : null;
  const setupTotal = status.setupPrice
    ? formatMoney({ ...status.setupPrice, amount: status.setupPrice.amount * added }, locale)
    : null;

  async function buy() {
    if (pending) return;
    setPending("buy");
    setError(null);
    try {
      const { url } = await rpc.billing.buyMailboxes({ packs });
      if (url) {
        window.location.assign(url);
        return;
      }
      await load();
      toast.success(t`Sending addresses updated`);
      onChanged?.();
      setPending(null);
    } catch {
      setError(t`Could not add sending addresses. Check payment details before trying again.`);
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
              <Trans>{status.quantity} paid</Trans>
            )
          ) : !price ? (
            <Trans>{perPack} addresses on a new domain.</Trans>
          ) : setup ? (
            <Trans>
              {perPack} addresses on a new domain: {price}, plus {setup} once for the domain.
            </Trans>
          ) : (
            <Trans>
              {perPack} addresses on a new domain: {price}.
            </Trans>
          )}
        </p>
      </div>
      <div className="flex flex-wrap items-center gap-3">
        <fieldset aria-labelledby={labelId} className="flex items-center gap-1">
          <Button
            variant="outline"
            size="icon-sm"
            aria-label={t`Fewer`}
            disabled={closed || !!pending || packs <= owned + 1}
            onClick={() => setPacks((n) => n - 1)}
          >
            <Minus />
          </Button>
          <output aria-live="polite" className="w-8 text-center text-[13px] tabular-nums">
            {packs}
          </output>
          <Button
            variant="outline"
            size="icon-sm"
            aria-label={t`More`}
            disabled={closed || !!pending || packs >= MAX_PACKS}
            onClick={() => setPacks((n) => n + 1)}
          >
            <Plus />
          </Button>
        </fieldset>
        <span className="text-[12.5px] tabular-nums text-foreground/70">
          {!total ? (
            <Trans>{addresses} addresses</Trans>
          ) : setupTotal ? (
            <Trans>
              {addresses} addresses · {total} · {setupTotal} once
            </Trans>
          ) : (
            <Trans>
              {addresses} addresses · {total}
            </Trans>
          )}
        </span>
        <div className="ml-auto flex items-center gap-2">
          {status.hasCustomer ? (
            <Button variant="ghost" size="sm" disabled={!!pending} onClick={() => void manage()}>
              {pending === "manage" ? <Spinner /> : null}
              <Trans>Payment details</Trans>
            </Button>
          ) : null}
          {closed ? (
            <Button size="sm" disabled>
              <Trans>Coming soon</Trans>
            </Button>
          ) : subscribed ? (
            <Button size="sm" disabled={!!pending || added < 1} onClick={() => setConfirming(true)}>
              {pending === "buy" ? <Spinner /> : null}
              <Trans>Add</Trans>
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
              <Trans>Add {addedAddresses} sending addresses?</Trans>
            </AlertDialogTitle>
            <AlertDialogDescription>
              {setupTotal ? (
                <Trans>
                  You pay {setupTotal} for the new domains and the rest of this month now. Your
                  monthly total becomes {total}.
                </Trans>
              ) : (
                <Trans>
                  You pay for the rest of this month now. Your monthly total becomes {total}.
                </Trans>
              )}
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
