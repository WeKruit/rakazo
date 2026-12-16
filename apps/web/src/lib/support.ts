import { useEffect, useState } from "react";
import { type AuthCapabilities, fetchAuthCapabilities } from "./auth-capabilities";

let known: AuthCapabilities | null = null;

/** The deployment's support address, or null when none is set. */
export function useSupportEmail(): string | null {
  return useDeploymentCapabilities()?.supportEmail ?? null;
}
export function useDeploymentCapabilities() {
  const [settings, setSettings] = useState(known);
  useEffect(() => {
    let active = true;
    fetchAuthCapabilities()
      .then((capabilities) => {
        known = capabilities;
        if (active) setSettings(known);
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, []);
  return settings;
}

export function supportMailto(email: string, subject: string): string {
  return `mailto:${email}?subject=${encodeURIComponent(subject)}`;
}
