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
  const session = authClient.useSession();
  const [given, family] = signUpName(session.data?.user.name);
  const [firstName, setFirstName] = useState(given);
  const [lastName, setLastName] = useState(family);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  if (request) {
    const email = request.email;
    const addresses = request.addresses.length
      ? request.addresses
      : email
        ? [email]
        : [];
    return (
      <div data-testid="sending-address-request" className="text-[12px] text-muted-foreground">
        {request.state === "ready" && addresses.length ? (
          <>
            <p>
              {addresses.length === 1 ? (
                <Trans>Emails to candidates go out from</Trans>
              ) : (
                <Trans>Emails to candidates go out from these {addresses.length} addresses</Trans>
              )}
            </p>
            <ul className="mt-0.5">
              {addresses.map((address) => (
                <li key={address} className="truncate text-foreground">
                  {address}
                </li>
              ))}
            </ul>
          </>
        ) : request.state === "failed" ? (
          <p>
            <Trans>Could not set up your address. We are on it.</Trans>
          </p>
        ) : email ? (
          <p>
            <Trans>Setting up {email}</Trans>
          </p>
        ) : (
          <p>
            <Trans>Setting up your address</Trans>
          </p>
        )}
      </div>
    );
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (pending || !firstName.trim()) return;
    setPending(true);
    setError(null);
    try {
      onRequested(await rpc.onboarding.claimAddress({ firstName, lastName }));
      // The claim saves this name on the account; read the session again so the app shows it.
      void session.refetch();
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
      className="flex flex-wrap items-end gap-2 pt-1"
    >
      <NameField
        label={t`First name`}
        autoComplete="given-name"
        value={firstName}
        onChange={setFirstName}
      />
      <NameField
        label={t`Last name`}
        autoComplete="family-name"
        value={lastName}
        onChange={setLastName}
      />
      <Button type="submit" size="sm" disabled={pending || !firstName.trim()}>
        {pending ? <Spinner /> : null}
        <Trans>Get my address</Trans>
      </Button>
      {error ? <p className="w-full text-[12px] text-destructive">{error}</p> : null}
    </form>
  );
}

function NameField({
  label,
  autoComplete,
  value,
  onChange,
}: {
  label: string;
  autoComplete: string;
  value: string;
  onChange: (value: string) => void;
}) {
  return (
    <label className="flex flex-col gap-1 text-[11.5px] text-muted-foreground">
      {label}
      <Input
        autoComplete={autoComplete}
        value={value}
        maxLength={60}
        onChange={(event) => onChange(event.target.value)}
        className="h-8 w-32"
      />
    </label>
  );
}
