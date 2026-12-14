import { Trans, useLingui } from "@lingui/react/macro";
import { USER_CONNECTIONS, userConnectionAt } from "@rakazo/core";
import { Button, cn, Skeleton } from "@rakazo/ui-web";
import { CheckCircle2, Circle } from "lucide-react";
import { type ReactNode, useContext, useEffect, useRef, useState } from "react";
import { rpc } from "../../lib/rpc";
import { SendingAddressClaim } from "./SendingAddressClaim";
import { OpenConnectionsContext } from "./shared";

type Setup = Awaited<ReturnType<typeof rpc.onboarding.setup>> & { calendar: boolean };

const CALENDAR = USER_CONNECTIONS.find((connection) => connection.slug === "google-calendar");

async function readSetup(): Promise<Setup> {
  const [setup, servers] = await Promise.all([rpc.onboarding.setup({}), rpc.mcp.servers.list()]);
  const calendar = servers.some(
    (server) =>
      server.enabled &&
      server.oauthStatus === "connected" &&
      userConnectionAt(server.endpoint) === CALENDAR,
  );
  return { ...setup, calendar };
}

/**
 * A new account's first-run setup: the sending address the product gave it and the calendar it
 * connects for interviews, each checked from the account's records. Gone once both are done.
 */
export function SetupChecklist() {
  const { t } = useLingui();
  const openConnections = useContext(OpenConnectionsContext);
  const [setup, setSetup] = useState<Setup | null | undefined>(undefined);
  // Finishing the last step here keeps the list on screen, so the recruiter sees what they got.
  const shownIncomplete = useRef(false);

  useEffect(() => {
    let active = true;
    const load = () =>
      readSetup()
        .then((next) => active && setSetup(next))
        .catch(() => active && setSetup((current) => current ?? null));
    void load();
    // Connecting happens in another panel or window; read again when the recruiter comes back.
    window.addEventListener("focus", load);
    return () => {
      active = false;
      window.removeEventListener("focus", load);
    };
  }, []);

  if (setup === undefined)
    return <Skeleton data-testid="setup-checklist-loading" className="h-24 w-full rounded-xl" />;
  if (!setup) return null;
  const sending = setup.sendingIncluded || setup.sendingAddress !== null;
  const steps = [...(sending ? [setup.sendingAddress !== null] : []), setup.calendar];
  const done = steps.filter(Boolean).length;
  if (done === steps.length && !shownIncomplete.current) return null;
  shownIncomplete.current = true;

  return (
    <section
      data-testid="setup-checklist"
      aria-label={t`Get set up`}
      className="rounded-xl border border-border px-4 py-3"
    >
      <div className="flex items-baseline justify-between gap-3">
        <h3 className="text-[13px] font-medium text-foreground">
          <Trans>Get set up</Trans>
        </h3>
        <span className="text-[12px] tabular-nums text-muted-foreground">
          <Trans>
            {done} of {steps.length} done
          </Trans>
        </span>
      </div>
      <ul className="mt-2 divide-y divide-border">
        {sending ? (
          <SetupStep
            done={setup.sendingAddress !== null}
            title={t`Sending address`}
            detail={
              setup.addressRequest
                ? null
                : setup.sendingAddress
                  ? t`Emails to candidates go out from ${setup.sendingAddress}`
                  : t`The name candidates see`
            }
          >
            {setup.sendingAddress && !setup.addressRequest ? null : (
              <SendingAddressClaim
                request={setup.addressRequest}
                onRequested={(addressRequest) =>
                  setSetup((current) =>
                    current
                      ? {
                          ...current,
                          addressRequest,
                          sendingAddress:
                            addressRequest.state === "ready" ? addressRequest.email : null,
                        }
                      : current,
                  )
                }
              />
            )}
          </SetupStep>
        ) : null}
        <SetupStep
          done={setup.calendar}
          title={t`Connect your calendar`}
          detail={setup.calendar ? t`Kruit can book interviews` : t`So Kruit can book interviews`}
          action={
            !setup.calendar && openConnections ? (
              <Button size="sm" variant="outline" onClick={openConnections}>
                <Trans>Connect</Trans>
              </Button>
            ) : null
          }
        />
      </ul>
    </section>
  );
}

function SetupStep({
  done,
  title,
  detail,
  action,
  children,
}: {
  done: boolean;
  title: string;
  detail: string | null;
  action?: ReactNode;
  children?: ReactNode;
}) {
  const Icon = done ? CheckCircle2 : Circle;
  return (
    <li data-testid="setup-step" data-done={done} className="flex items-center gap-3 py-2.5">
      <Icon
        aria-hidden
        className={cn("size-4 shrink-0", done ? "text-success" : "text-muted-foreground")}
      />
      <div className="min-w-0 flex-1">
        <p className={cn("text-[13px]", done ? "text-muted-foreground" : "text-foreground")}>
          {title}
        </p>
        {detail ? <p className="truncate text-[12px] text-muted-foreground">{detail}</p> : null}
        {children}
      </div>
      {action}
    </li>
  );
}
