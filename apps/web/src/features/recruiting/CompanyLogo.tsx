import { useLinkFavicon } from "@rakazo/chat-ui/web-contexts";
import { memo, useContext, useEffect, useState } from "react";
import { rpc } from "../../shared/rpc";
import { ProfileImage } from "./ProfileImage";
import { profileImageUrl } from "./profileAssets";
import { StoredProfilesOnly } from "./shared";

function logoInitials(name: string) {
  const letters = [...name].filter((char) => /\p{L}|\p{N}/u.test(char));
  const words = name.split(/\s+/).filter((word) => /\p{L}|\p{N}/u.test(word));
  if (words.length > 1) {
    return words
      .slice(0, 2)
      .map((word) => [...word][0] ?? "")
      .join("")
      .toUpperCase();
  }
  return letters.slice(0, 2).join("").toUpperCase();
}

type Site = { host: string | null; icon?: string };
const companySites = new Map<string, Site>();
const pendingSites = new Map<string, Promise<Site>>();
const NO_SITE: Site = { host: null };

const SITE_ATTEMPTS = 5;
const SITE_BATCH = 50;
let queuedSites: Array<{
  name: string;
  resolve: (answer: SiteAnswer) => void;
  reject: (error: unknown) => void;
}> = [];

type SiteAnswer = { host: string | null; icon?: string; retry?: boolean };

/** A results page's logos are asked for together, one request instead of one per company. */
function askCompanySite(name: string): Promise<SiteAnswer> {
  return new Promise((resolve, reject) => {
    if (queuedSites.length === 0)
      setTimeout(() => {
        const batch = queuedSites;
        queuedSites = [];
        for (let start = 0; start < batch.length; start += SITE_BATCH) {
          const part = batch.slice(start, start + SITE_BATCH);
          // A missing client fails this batch like a failed request, never the timer itself.
          Promise.resolve()
            .then(() => rpc.links.companySites({ names: part.map((entry) => entry.name) }))
            .then(({ sites }) => {
              for (const [index, entry] of part.entries()) entry.resolve(sites[index]!);
            })
            .catch((error: unknown) => {
              for (const entry of part) entry.reject(error);
            });
        }
      }, 20);
    queuedSites.push({ name, resolve, reject });
  });
}

function lookupCompanySite(name: string, attempt = 0): Promise<Site> {
  const key = name.trim().toLowerCase();
  if (companySites.has(key)) return Promise.resolve(companySites.get(key)!);
  const pending = pendingSites.get(key);
  if (pending) return pending;
  // A logo is decoration: any failure, even a missing client, leaves the initials. A busy
  // server is not a miss, so it is asked again later and never remembered as one.
  const lookup = Promise.resolve()
    .then(() => askCompanySite(name.trim().slice(0, 200)))
    .then(async ({ host, icon, retry }) => {
      pendingSites.delete(key);
      if (!retry) {
        const site = { host, ...(icon ? { icon } : {}) };
        companySites.set(key, site);
        return site;
      }
      if (attempt + 1 >= SITE_ATTEMPTS) return NO_SITE;
      await new Promise((resolve) => setTimeout(resolve, 3000 * (attempt + 1)));
      return lookupCompanySite(name, attempt + 1);
    })
    .catch(() => {
      pendingSites.delete(key);
      return NO_SITE;
    });
  pendingSites.set(key, lookup);
  return lookup;
}

/** The organization's own site host (and logo, when found with it) our API found from its name. */
function useCompanySite(name: string, enabled: boolean): Site {
  const key = name.trim().toLowerCase();
  const [found, setFound] = useState<{ key: string; site: Site }>();
  useEffect(() => {
    if (!enabled || !key) return;
    let current = true;
    void lookupCompanySite(name).then((site) => current && setFound({ key, site }));
    return () => {
      current = false;
    };
  }, [key, enabled]);
  if (!enabled) return NO_SITE;
  return companySites.get(key) ?? (found?.key === key ? found.site : NO_SITE);
}

function sameSite(a: string, b: string | null) {
  const bare = (host: string) => host.toLowerCase().replace(/^www\./, "");
  return b !== null && bare(a) === bare(b);
}

/**
 * A supplied company/school image, or the icon of its own website (looked up by our API, which
 * reads the site's declared icon, so the browser never contacts the site); otherwise initials.
 * The organization's indexed logo, found by its name, comes before its site's icon.
 */
export const CompanyLogo = memo(function CompanyLogo({
  name,
  src,
  host,
  small = false,
}: {
  name: string;
  src?: string | null;
  host?: string | null;
  small?: boolean;
}) {
  const storedOnly = useContext(StoredProfilesOnly);
  // An image that fails to load (an expired profile link) gives way to the next source.
  const [failed, setFailed] = useState<readonly string[]>([]);
  const usable = (url: string | null | undefined) => (url && !failed.includes(url) ? url : null);
  const supplied = usable(profileImageUrl(src));
  // Asked by name even when the site is known: many large companies' sites turn away the icon
  // lookup (prod 12-15: amd.com), and the organization index keeps their own logo.
  const found = useCompanySite(name, !storedOnly && !supplied);
  const site = host ?? found.host;
  // The indexed logo is this organization's only when the index found the same site.
  const indexed = usable(found.icon && (!host || sameSite(host, found.host)) ? found.icon : null);
  const logo = supplied ?? indexed;
  const { icon, unusable } = useLinkFavicon(!storedOnly && !logo && site ? `https://${site}/` : "");
  return (
    <ProfileImage
      src={logo ?? icon}
      onUnusable={logo ? () => setFailed((urls) => [...urls, logo]) : unusable}
      fallback={logoInitials(name)}
      className={`flex shrink-0 items-center justify-center overflow-hidden bg-muted font-medium text-muted-foreground ${
        small ? "size-4 rounded-sm text-[8px]" : "size-10 rounded-md text-xs"
      }`}
    />
  );
});

/** Where an organization's name links: its supplied page, else the site our API found for it. */
export function useOrganizationHref(name: string, href: string | null, host?: string | null) {
  const storedOnly = useContext(StoredProfilesOnly);
  const found = useCompanySite(name, !storedOnly && !href && !host);
  const site = host ?? found.host;
  return href ?? (site ? `https://${site}/` : null);
}
