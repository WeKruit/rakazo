import { useLingui } from "@lingui/react/macro";
import type { AiConsentStatus } from "@rakazo/contracts";
import { Button } from "@rakazo/ui-web";
import { useEffect, useState } from "react";
import { rpc } from "../../shared/rpc";

export function AiDataSettingsPanel({
  onConsentChange,
}: {
  onConsentChange?: (allowed: boolean) => void;
}) {
  const { t } = useLingui();
  const [status, setStatus] = useState<AiConsentStatus>();
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    let active = true;
    rpc.aiConsent.status({ uses: ["model"] }).then(
      (next) => {
        if (active) setStatus(next);
      },
      () => {
        if (active) setFailed(true);
      },
    );
    return () => {
      active = false;
    };
  }, [retry]);

  const recipient = status?.recipients.find((entry) => entry.purpose === "draft");
  async function change() {
    if (busy || !recipient || !status) return;
    setBusy(true);
    try {
      const next = await (recipient.allowed
        ? rpc.aiConsent.revoke({ key: recipient.key })
        : rpc.aiConsent.allow({
            scope: status.scope,
            version: status.version,
            keys: [recipient.key],
          }));
      setStatus(next);
      onConsentChange?.(next.recipients.some((item) => item.key === recipient.key && item.allowed));
    } catch {
      setFailed(true);
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="space-y-3 text-sm">
      <h3 className="font-medium">{t`Tab suggestions`}</h3>
      {failed ? (
        <div role="alert" className="space-y-2">
          <p>{t`Could not confirm data sharing. Reload to check your current choice.`}</p>
          <Button
            variant="outline"
            onClick={() => {
              setStatus(undefined);
              setFailed(false);
              setRetry((n) => n + 1);
            }}
          >{t`Reload`}</Button>
        </div>
      ) : !status ? (
        <p role="status">{t`Loading…`}</p>
      ) : !recipient ? (
        <p>{t`Suggestions are unavailable in this workspace.`}</p>
      ) : (
        <>
          <p className="max-w-prose leading-relaxed text-muted-foreground">{recipient.detail}</p>
          <p>{t`Accept a draft with Tab, Space or a tap. You decide when to send it.`}</p>
          <div className="flex flex-wrap items-center gap-3">
            <Button
              disabled={busy}
              variant={recipient.allowed ? "outline" : "default"}
              onClick={change}
            >
              {recipient.allowed ? t`Revoke` : t`Allow`}
            </Button>
            <span role="status">{busy ? t`Saving…` : recipient.allowed ? t`On` : t`Off`}</span>
            {recipient.privacyUrl && (
              <a
                className="underline"
                href={recipient.privacyUrl}
                target="_blank"
                rel="noopener noreferrer"
              >{t`Privacy policy`}</a>
            )}
          </div>
        </>
      )}
    </section>
  );
}
