import type { RecruitingSavedProfile } from "@rakazo/contracts";
import { Phone } from "lucide-react";
import { ProfileMailIcon } from "./ProfileMailIcon";
import { ProfileSourceIcon } from "./ProfileSourceIcon";
import { profileImageUrl, profileLinkUrl } from "./profileAssets";

type Profile = Pick<
  RecruitingSavedProfile,
  "githubUrl" | "websiteUrl" | "stackOverflowUrl" | "experience" | "skills"
> | null;

/** The person's public profiles we hold: LinkedIn first, then the other links the profile states. */
export function personLinks(linkedinUrl: string | null | undefined, profile: Profile | undefined) {
  const links = new Map<string, string>();
  const linkedin = profileImageUrl(linkedinUrl);
  if (linkedin) links.set(linkedin, "LinkedIn");
  for (const [label, value] of [
    ["GitHub", profile?.githubUrl],
    ["Website", profile?.websiteUrl],
    ["Stack Overflow", profile?.stackOverflowUrl],
  ] as const) {
    const href = profileLinkUrl(value);
    if (href && !links.has(href)) links.set(href, label);
  }
  return [...links].map(([href, label]) => ({ href, label }));
}

/** The industries of the companies the person worked at, current job first, as saved. */
export function personIndustries(profile: Profile | undefined) {
  const jobs = [...(profile?.experience ?? [])].sort(
    (a, b) => Number(b.is_current === true) - Number(a.is_current === true),
  );
  const seen = new Map<string, string>();
  for (const job of jobs) {
    const industry = job.company_industry?.trim();
    if (industry && !seen.has(industry.toLowerCase())) seen.set(industry.toLowerCase(), industry);
  }
  return [...seen.values()];
}

export function ContactCell({ email, phone }: { email?: string | null; phone?: string | null }) {
  if (!email && !phone) return <span className="text-muted-foreground">—</span>;
  return (
    <div className="min-w-0 space-y-0.5 text-xs">
      {email ? (
        <a
          href={`mailto:${email}`}
          className="flex min-w-0 items-center gap-1 text-muted-foreground hover:text-foreground hover:underline"
          title={email}
        >
          <ProfileMailIcon className="size-4 shrink-0" />
          <span className="truncate">{email}</span>
        </a>
      ) : null}
      {phone ? (
        <p className="flex min-w-0 items-center gap-1 text-muted-foreground" title={phone}>
          <Phone size={14} className="shrink-0" aria-hidden />
          <span className="truncate">{phone}</span>
        </p>
      ) : null}
    </div>
  );
}

export function ProfilesCell({
  name,
  links,
}: {
  name: string;
  links: readonly { href: string; label: string }[];
}) {
  if (!links.length) return <span className="text-muted-foreground">—</span>;
  return (
    <div className="flex min-w-0 flex-wrap items-center gap-0.5">
      {links.map(({ href, label }) => (
        <a
          key={href}
          className="flex size-7 shrink-0 items-center justify-center rounded text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring"
          href={href}
          target="_blank"
          rel="noopener noreferrer"
          aria-label={`${name} · ${label}`}
          title={label}
        >
          <ProfileSourceIcon href={href} className="size-4" />
        </a>
      ))}
    </div>
  );
}

export function IndustryCell({ industries }: { industries: readonly string[] }) {
  if (!industries.length) return <span className="text-muted-foreground">—</span>;
  return (
    <p className="line-clamp-2 break-words text-xs" title={industries.join(" · ")}>
      {industries.slice(0, 3).join(" · ")}
      {industries.length > 3 ? (
        <span className="text-muted-foreground"> +{industries.length - 3}</span>
      ) : null}
    </p>
  );
}

export function SkillsCell({ skills }: { skills: readonly string[] | undefined }) {
  if (!skills?.length) return <span className="text-muted-foreground">—</span>;
  return (
    <p className="line-clamp-2 break-words text-xs" title={skills.join(", ")}>
      {skills.slice(0, 4).join(" · ")}
      {skills.length > 4 ? (
        <span className="text-muted-foreground"> +{skills.length - 4}</span>
      ) : null}
    </p>
  );
}
