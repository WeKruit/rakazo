import { Trans, useLingui } from "@lingui/react/macro";
import type { MailboxPurchaseStatus } from "@rakazo/contracts";
import { Button, Input, Label } from "@rakazo/ui-web";
import { useEffect, useId, useState } from "react";
import { formatBillingPrice } from "../lib/billing";
import { rpc } from "../lib/rpc";

/** Extra sending addresses the account pays for, under the plan's own (mailbox-purchase.md). */
export function MailboxPurchase() {
  const { t, i18n } = useLingui();
  const inputId = useId();
  const [status, setStatus] = useState<MailboxPurchaseStatus | null>(null);
  const [quantity, setQuantity] = useState(1);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    rpc.billing
      .mailboxes()
      .then((next) => {
        if (!active) return;
        setStatus(next);
        setQuantity(next.quantity + 1);
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, []);

  if (!status?.enabled || !status.price) return null;

  async function run(action: () => Promise<{ url: string | null }>) {
    if (pending) return;
    setPending(true);
    setError(null);
    try {
      const { url } = await action();
      if (url) window.location.assign(url);
      else setStatus(await rpc.billing.mailboxes());
    } catch {
      setError(t`Could not open payment`);
    } finally {
      setPending(false);
    }
  }

  const price = formatBillingPrice(status.price, i18n.locale || "en");
  return (
    <div data-testid="mailbox-purchase" className="space-y-2 pt-1">
      <div className="flex items-end gap-2">
        <div className="space-y-1">
          <Label htmlFor={inputId} className="text-[12.5px] font-normal text-foreground/75">
            <Trans>Extra sending addresses · {price} each</Trans>
          </Label>
          <Input
            id={inputId}
            type="number"
            min={1}
            max={100}
            value={quantity}
            onChange={(event) =>
              setQuantity(Math.max(1, Math.min(100, Number(event.target.value) || 1)))
            }
            className="h-8 w-20"
          />
        </div>
        <Button
          size="sm"
          disabled={pending || quantity === status.quantity}
          onClick={() => void run(() => rpc.billing.buyMailboxes({ quantity }))}
        >
          <Trans>Buy</Trans>
        </Button>
        {status.hasCustomer ? (
          <Button
            variant="secondary"
            size="sm"
            disabled={pending}
            onClick={() => void run(() => rpc.billing.manageMailboxes())}
          >
            <Trans>Manage</Trans>
          </Button>
        ) : null}
      </div>
      {error ? (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      ) : null}
    </div>
  );
}
