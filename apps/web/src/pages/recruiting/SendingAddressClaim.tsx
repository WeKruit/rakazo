import { Trans, useLingui } from "@lingui/react/macro";
import type { FreeAddressRequest } from "@rakazo/contracts";
import { Button, Input, Spinner } from "@rakazo/ui-web";
import { type FormEvent, useState } from "react";
import { authClient } from "../../lib/auth";
import { rpc } from "../../lib/rpc";

/** The name the person gave at sign-up, as first and last name; nothing when it is an address. */
function signUpName(name: string | null | undefined): [string, string] {
  const words = (name ?? "").trim().split(" ").filter(Boolean);
  if (!words.length || words.some((word) => word.includes("@"))) return ["", ""];
  return [words[0]!, words.slice(1).join(" ")];
}

/**
 * The account's one free sending address (docs/superpowers/plans/2026-12-13-free-sending-address.md):
 * the name to send under, then one request; afterwards the address and whether it is ready.
 */
export function SendingAddressClaim({
  request,
  onRequested,
}: {
  request: FreeAddressRequest | null;
  onRequested: (request: FreeAddressRequest) => void;
}) {
  const { t } = useLingui();
  const [given, family] = signUpName(authClient.useSession().data?.user.name);
  const [firstName, setFirstName] = useState(given);
  const [lastName, setLastName] = useState(family);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  if (request) {
    const email = request.email;
    return (
      <p data-testid="sending-address-request" className="text-[12px] text-muted-foreground">
        {request.state === "ready" && email ? (
          <Trans>Emails to candidates go out from {email}</Trans>
        ) : request.state === "failed" ? (
          <Trans>Could not set up your address. We are on it.</Trans>
        ) : email ? (
          <Trans>Setting up {email}</Trans>
        ) : (
          <Trans>Setting up your address</Trans>
        )}
      </p>
    );
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (pending || !firstName.trim()) return;
    setPending(true);
    setError(null);
    try {
      onRequested(await rpc.onboarding.claimAddress({ firstName, lastName }));
    } catch {
      setError(t`Could not request your address. Try again.`);
    } finally {
      setPending(false);
    }
  }

  return (
    <form
      data-testid="sending-address-claim"
      onSubmit={(event) => void submit(event)}
      className="flex flex-wrap items-center gap-2 pt-1"
    >
      <Input
        aria-label={t`First name`}
        placeholder={t`First name`}
        autoComplete="given-name"
        value={firstName}
        maxLength={60}
        onChange={(event) => setFirstName(event.target.value)}
        className="h-8 w-32"
      />
      <Input
        aria-label={t`Last name`}
        placeholder={t`Last name`}
        autoComplete="family-name"
        value={lastName}
        maxLength={60}
        onChange={(event) => setLastName(event.target.value)}
        className="h-8 w-32"
      />
      <Button type="submit" size="sm" disabled={pending || !firstName.trim()}>
        {pending ? <Spinner /> : null}
        <Trans>Get my address</Trans>
      </Button>
      {error ? <p className="w-full text-[12px] text-destructive">{error}</p> : null}
    </form>
  );
}
