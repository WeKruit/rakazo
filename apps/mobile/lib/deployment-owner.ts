import { useEffect, useState } from "react";
import type { MobileMe } from "./api";
import { rpc } from "./api";

/**
 * Customers are recruiters (maintainer, 11-29): developer entry points (making bots, groups and
 * spaces, bot settings, the computer, the app catalog) show only to the deployment owner. Hidden
 * until the account says otherwise; the API refuses those calls from anyone else either way.
 */
export function useDeploymentOwner(): boolean {
  const [owner, setOwner] = useState(false);
  useEffect(() => {
    let active = true;
    rpc<MobileMe>("me")
      .then((me) => {
        if (active) setOwner(me.isDeploymentOwner === true);
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, []);
  return owner;
}
