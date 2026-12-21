import type { EmailNotice as EmailNoticeKind, RecruitingSavedProfile } from "@rakazo/contracts";
import { Plural, Trans } from "@lingui/react/macro";
import { Phone, Trophy } from "lucide-react";
import { EmailNotice } from "../../shared/components/EmailNotice";
import { ProfileMailIcon } from "./ProfileMailIcon";
import { ProfileSourceIcon } from "./ProfileSourceIcon";
import { profileImageUrl, profileLinkUrl } from "./profileAssets";

type Profile = Pick<
  RecruitingSavedProfile,
  "githubUrl" | "websiteUrl" | "stackOverflowUrl" | "experience" | "skills" | "profileEvidence"
> | null;

/** What the profile states in one section (skills, publications, …), in its own words, once each. */
function stated(profile: Profile | undefined, section: string, extra: readonly string[] = []) {
  const values = new Map<string, string>();
  for (const value of [
    ...extra,
    ...(profile?.profileEvidence ?? []).flatMap((fact) => (fact.section === section ? [fact.value] : [])),
  ]) {
    const text = value.trim();
    if (text && !values.has(text.toLowerCase())) values.set(text.toLowerCase(), text);
  }
  return [...values.values()];
}

/** The skills the profile lists: the structured list and the skills section the profile states. */
export function personSkills(profile: Profile | undefined) {
  return stated(profile, "skills", profile?.skills ?? []);
}

/** The honors and awards the profile lists (competitions, prizes, scholarships). */
export function personHonors(profile: Profile | undefined) {
  return stated(profile, "honors");
}

const squash = (text: string) => text.replace(/\s+/g, " ").trim().toLowerCase();

/**
 * Whether a passage is the person's own words: every part of it (the search joins quoted parts
 * with ";") occurs exactly, apart from spacing and case, in the text their saved profile holds.
 */
export function quotedFromProfile(
  profile: (Profile & Partial<Pick<RecruitingSavedProfile, "headline" | "summary" | "education">>) | undefined,
) {
  if (!profile) return () => false;
  const words = squash(
    [
      profile.headline,
      profile.summary,
      ...profile.experience.flatMap((job) => [job.title, job.description]),
      ...(profile.education ?? []).flatMap((school) => Object.values(school)),
      ...(profile.profileEvidence ?? []).map((fact) => fact.value),
      ...(profile.skills ?? []),
    ]
      .filter((value): value is string => typeof value === "string")
      .join("\n"),
  );
  return (passage: string) => {
    const parts = passage.split(";").map(squash).filter(Boolean);
    return parts.length > 0 && parts.every((part) => words.includes(part));
  };
}

/** The publications the profile lists. */
export function personPapers(profile: Profile | undefined) {
  return stated(profile, "publications");
}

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

export function ContactCell({
  email,
  phone,
  lookingUpEmail,
  notice,
}: {
  email?: string | null;
  phone?: string | null;
  lookingUpEmail?: boolean;
  /** Why the shown address may be wrong to send to. */
  notice?: EmailNoticeKind;
}) {
  if (!email && !phone && !lookingUpEmail) return <span className="text-muted-foreground">—</span>;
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
      {email ? <EmailNotice notice={notice} /> : null}
      {!email && lookingUpEmail ? (
        <p className="text-muted-foreground">
          <Trans>Still looking. Check back in a few minutes.</Trans>
        </p>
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
  papers = [],
  honors = [],
}: {
  name: string;
  links: readonly { href: string; label: string }[];
  papers?: readonly string[];
  honors?: readonly string[];
}) {
  if (!links.length && !papers.length && !honors.length)
    return <span className="text-muted-foreground">—</span>;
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
      {papers.length ? (
        <span
          className="whitespace-nowrap rounded bg-muted px-1.5 py-0.5 text-[11px] text-muted-foreground"
          title={papers.join("\n")}
        >
          <Plural value={papers.length} one="# paper" other="# papers" />
        </span>
      ) : null}
      {honors.length ? (
        <span
          className="flex items-center gap-0.5 whitespace-nowrap rounded bg-muted px-1.5 py-0.5 text-[11px] text-foreground"
          title={honors.join("\n")}
        >
          <Trophy size={12} aria-hidden />
          <Plural value={honors.length} one="# award" other="# awards" />
        </span>
      ) : null}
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
