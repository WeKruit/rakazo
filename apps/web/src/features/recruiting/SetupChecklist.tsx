import { Trans, useLingui } from "@lingui/react/macro";
import { USER_CONNECTIONS, userConnectionAt } from "@rakazo/core";
import { Button, cn, Skeleton } from "@rakazo/ui-web";
import { CheckCircle2, Circle } from "lucide-react";
import { type ReactNode, useContext, useEffect, useRef, useState } from "react";
import { rpc } from "../../shared/rpc";
import { OpenConnectionsContext } from "./shared";

type Setup = { calendar: boolean };

const CALENDAR = USER_CONNECTIONS.find((connection) => connection.slug === "google-calendar");

async function readSetup(): Promise<Setup> {
  const servers = await rpc.mcp.servers.list();
  const calendar = servers.some(
    (server) =>
      server.enabled &&
      server.oauthStatus === "connected" &&
      userConnectionAt(server.endpoint) === CALENDAR,
  );
  return { calendar };
}

/**
 * A new account's first-run setup: the calendar it connects for interviews, checked from the
 * account's records. Sending needs no setup: the product gives each account its addresses on its
 * first email. Gone once done.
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
  const steps = [setup.calendar];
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
}: {
  done: boolean;
  title: string;
  detail: string | null;
  action?: ReactNode;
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
      </div>
      {action}
    </li>
  );
}
