import { i18n } from "@lingui/core";
import { I18nProvider } from "@lingui/react";
import type { ReactNode } from "react";
import { useEffect, useState } from "react";
import { bootstrapI18n } from "../i18n";
import { Shimmer } from "./ai/primitives";
import { MarkdownLinkPrompt } from "./markdown-link-prompt";

export function I18nBootstrap({ children }: { children: ReactNode }) {
  const [ready, setReady] = useState(() => i18n.locale === "en");

  useEffect(() => {
    let cancelled = false;
    void bootstrapI18n().finally(() => {
      if (!cancelled) setReady(true);
    });
    return () => {
      cancelled = true;
    };
  }, []);

  if (!ready) {
    return (
      <div
        role="status"
        className="grid h-full place-items-center text-muted-foreground/80"
        data-rakazo-app-state="i18n-pending"
      >
        <Shimmer>Loading…</Shimmer>
      </div>
    );
  }

  return (
    <I18nProvider i18n={i18n}>
      <MarkdownLinkPrompt>{children}</MarkdownLinkPrompt>
    </I18nProvider>
  );
}
