import type {
  CandidateEmailLookupOutput,
  RecruitingCandidate,
  RecruitingRoleCandidate,
  RecruitingSavedProfile,
} from "@rakazo/contracts";
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useLocation, useNavigate, useSearchParams } from "react-router-dom";
import type { ProfileCriterionRevision } from "./profile";
import type { RecruitingTabProps } from "./shared";

/** The person a detail view shows, as the opening row already displayed it. */
export type RecruitingDetailPerson = {
  candidateId: string;
  savedProfile?: RecruitingSavedProfile | null;
  searchCandidateKey?: string;
  profileImageUrl?: string | null;
  companyLogoUrl?: string | null;
  companyWebsiteUrl?: string | null;
  /** Every role the person is in; groupId and candidateKey open their records in that role. */
  roles?: readonly {
    id: string;
    title: string;
    shortlisted?: boolean;
    groupId?: string | null;
    candidateKey?: string | null;
  }[];
  name: string;
  email?: string | null;
  phone?: string | null;
  title?: string | null;
  company?: string | null;
  profile?: NonNullable<RecruitingRoleCandidate["crm"]>["profile"];
  location?: string | null;
  linkedinUrl?: string | null;
  stage?: string | null;
  contactStatus?: string | null;
  outreachStatus?: string | null;
};

export type RecruitingDetailView =
  | "thread"
  | "contact"
  | "interview"
  | "activity"
  | "tasks"
  | "notes"
  | "sequences"
  | "roles"
  | "resume";

export type RecruitingDetailTarget = {
  view: RecruitingDetailView;
  collection?: { label: string; index: number; total: number };
  person: RecruitingDetailPerson;
  role: Pick<RecruitingTabProps, "roleId" | "spaceId" | "conversation"> | null;
  /** The person's search result, when they have one. */
  candidate?: RecruitingCandidate;
  roleRanking?: RecruitingCandidate["ranking"] | null;
  /** Definitions from the opening role; only used when the source revision matches exactly. */
  criterionRevision?: ProfileCriterionRevision;
  /** False when the person has no CRM record, so `candidateId` reads no CRM mail or calendar. */
  crm?: boolean;
  /** What the opening list can do for this person; nothing here sends a message. */
  actions?: {
    emailDraft?: () => void;
    /** The role's email lookup for this person, run from the page. */
    findEmail?: () => Promise<CandidateEmailLookupOutput>;
    shortlist?: {
      shortlisted: boolean;
      set: (shortlisted: boolean) => Promise<boolean>;
    };
    openEvidence?: (trigger: HTMLElement) => void;
  };
  /** The neighbouring person in the opening list, to walk it without closing the panel. */
  walk?: (step: -1 | 1) => RecruitingDetailTarget | undefined;
};

/** Search parameter holding the open detail; history entries make browser Back close it. */
export const DETAIL_PARAM = "detail";
/** How long a loaded link waits for its list before the URL drops it. */
const PENDING_DETAIL_MS = 20_000;

export function detailKey(target: RecruitingDetailTarget) {
  return `${target.view}.${target.person.candidateId}`;
}

/** Restore only a known tab for this exact list person; candidate keys may contain dots. */
export function pendingDetailTarget(
  target: RecruitingDetailTarget,
  pending: string,
): RecruitingDetailTarget | undefined {
  const views: readonly RecruitingDetailView[] = [
    "contact",
    "thread",
    "interview",
    "activity",
    "tasks",
    "notes",
    "sequences",
    "roles",
    "resume",
  ];
  // A link names the person by their list id, their saved search key or their CRM record, so any
  // tab (profile, interview briefing, notes, emails …) opens from a chat card or another page.
  const sourced = target.candidate?.candidateKey ?? target.person.searchCandidateKey;
  const ids = [
    target.person.candidateId,
    ...(sourced ? [`sourced:${sourced}`] : []),
    ...(target.crm ? [`crm:${target.person.candidateId}`] : []),
  ];
  const view = views.find((view) => ids.some((id) => pending === `${view}.${id}`));
  return view ? { ...target, view } : undefined;
}

export type RecruitingDetailController = {
  stack: readonly RecruitingDetailTarget[];
  current?: RecruitingDetailTarget;
  /** Opens a target on top of the stack (one history entry), keeping the page underneath. */
  open: (target: RecruitingDetailTarget) => void;
  /** Shows another target in place of the current one, without a new history entry. */
  replace: (target: RecruitingDetailTarget) => void;
  back: () => void;
  close: () => void;
  /** A detail named by the URL on load, waiting for its list to show that person. */
  pending: string | null;
  /** Shows the person a loaded URL names, without adding a history entry. */
  restore: (target: RecruitingDetailTarget) => void;
};

const DetailContext = createContext<RecruitingDetailController | null>(null);
export const RecruitingDetailProvider = DetailContext.Provider;

/** The open-detail API, or null outside a workbench that hosts the detail panel. */
export function useRecruitingDetail(rows?: readonly { sourced?: RecruitingCandidate | null }[]) {
  const detail = useContext(DetailContext);
  const current = detail?.current;
  // A link can restore the cached row before the list revalidates. Keep the open tab and edits.
  useEffect(() => {
    const previous = current?.candidate;
    const shortlist = current?.actions?.shortlist;
    if (!detail || !previous || !shortlist || current.role?.roleId !== previous.roleId) return;
    const candidate = rows?.find(({ sourced }) =>
      sourced?.roleId === previous.roleId && sourced.candidateKey === previous.candidateKey
    )?.sourced;
    if (!candidate || candidate.revision <= previous.revision) return;
    detail.replace({
      ...current,
      candidate,
      actions: { ...current.actions, shortlist: { ...shortlist, shortlisted: candidate.shortlisted } },
    });
  }, [detail, current, rows]);
  return detail;
}

/**
 * How many panel entries sit on top of the page in this history entry. Kept in the entry's own
 * history state, which survives a reload, so Close still knows how far to unwind after one.
 */
function entryDepth(state: unknown) {
  const depth = (state as { detailDepth?: unknown } | null)?.detailDepth;
  return typeof depth === "number" && depth > 0 ? depth : 0;
}

/**
 * Navigation options for opening a person's profile on another page (the Emails page opening the
 * role's profile): the opened page's history entry counts the panel, so its Back and Close return
 * to the page that opened it instead of the list underneath (PM 12-15: Back from a profile opened
 * on an email landed on the role's Candidates).
 */
export const OPEN_PROFILE_FROM_ANOTHER_PAGE = { state: { detailDepth: 1 } } as const;

/**
 * Detail panel state. Each open pushes one history entry carrying `?detail=`; Back and browser
 * Back pop it, Close unwinds every entry the panel pushed (counted in history state, so a reload
 * keeps the count) and closes a shared link's panel in place. Focus returns to the opener on
 * close. `resetKey` (the conversation) clears the stack when the page underneath changes.
 */
export function useRecruitingDetailController(resetKey?: string): RecruitingDetailController {
  const [searchParams, setSearchParams] = useSearchParams();
  const navigate = useNavigate();
  const location = useLocation();
  const depthRef = useRef(0);
  depthRef.current = entryDepth(location.state);
  const [stack, setStack] = useState<RecruitingDetailTarget[]>([]);
  const stackRef = useRef(stack);
  stackRef.current = stack;
  const returnFocus = useRef<HTMLElement | null>(null);
  const param = searchParams.get(DETAIL_PARAM);
  // A shared or reloaded link names a person but carries no row; the list restores it once loaded.
  const [pending, setPending] = useState<string | null>(param);
  const pendingRef = useRef(pending);
  pendingRef.current = pending;

  useEffect(() => {
    const current = stackRef.current;
    if (!param) {
      if (current.length) setStack([]);
      if (pendingRef.current) setPending(null);
      return;
    }
    let index = current.length - 1;
    while (index >= 0 && detailKey(current[index]!) !== param) index -= 1;
    if (index === -1 && !current.length && param === pendingRef.current) return;
    if (index === -1) {
      // A search-result link has no row snapshot yet, just like a reloaded link.
      setPending(param);
      if (current.length) setStack([]);
    } else if (index < current.length - 1) setStack(current.slice(0, index + 1));
  }, [param]);

  // The URL names the person on screen: a concurrent search-param write must not leave
  // `?detail=` pointing at someone the panel no longer shows.
  useEffect(() => {
    const top = stack.at(-1);
    if (!top || param === detailKey(top)) return;
    setSearchParams(
      (previous) => {
        const next = new URLSearchParams(previous);
        next.set(DETAIL_PARAM, detailKey(top));
        return next;
      },
      { replace: true, state: { detailDepth: depthRef.current } },
    );
  }, [stack]);

  // A link no list can show (another view, a person no longer listed) is dropped.
  useEffect(() => {
    if (!pending) return;
    const timer = setTimeout(() => {
      if (pendingRef.current !== pending) return;
      setPending(null);
      if (stackRef.current.length) return;
      setSearchParams(
        (previous) => {
          const next = new URLSearchParams(previous);
          if (next.get(DETAIL_PARAM) === pending) next.delete(DETAIL_PARAM);
          return next;
        },
        { replace: true },
      );
    }, PENDING_DETAIL_MS);
    return () => clearTimeout(timer);
  }, [pending]);

  const lastReset = useRef(resetKey);
  useEffect(() => {
    if (lastReset.current === resetKey) return;
    lastReset.current = resetKey;
    if (!stackRef.current.length) return;
    setStack([]);
    setSearchParams(
      (previous) => {
        const next = new URLSearchParams(previous);
        next.delete(DETAIL_PARAM);
        return next;
      },
      { replace: true },
    );
  }, [resetKey]);

  const open = useCallback(
    (target: RecruitingDetailTarget) => {
      const current = stackRef.current;
      const top = current.at(-1);
      if (top && detailKey(top) === detailKey(target)) return;
      if (!current.length)
        returnFocus.current =
          document.activeElement instanceof HTMLElement ? document.activeElement : null;
      const next = [...current, target];
      stackRef.current = next;
      setStack(next);
      setSearchParams(
        (previous) => {
          const params = new URLSearchParams(previous);
          params.set(DETAIL_PARAM, detailKey(target));
          return params;
        },
        { state: { detailDepth: depthRef.current + 1 } },
      );
    },
    [setSearchParams],
  );
  const replace = useCallback(
    (target: RecruitingDetailTarget) => {
      const current = stackRef.current;
      if (!current.length) return;
      const next = [...current.slice(0, -1), target];
      stackRef.current = next;
      setStack(next);
      if (detailKey(current.at(-1)!) === detailKey(target)) return;
      setSearchParams(
        (previous) => {
          const params = new URLSearchParams(previous);
          params.set(DETAIL_PARAM, detailKey(target));
          return params;
        },
        { replace: true, state: { detailDepth: depthRef.current } },
      );
    },
    [setSearchParams],
  );
  const restore = useCallback((target: RecruitingDetailTarget) => {
    const key = pendingRef.current;
    if (!key || pendingDetailTarget(target, key)?.view !== target.view || stackRef.current.length)
      return;
    setPending(null);
    stackRef.current = [target];
    setStack([target]);
  }, []);
  const back = useCallback(() => navigate(-1), [navigate]);
  const close = useCallback(() => {
    if (!stackRef.current.length) return;
    const depth = depthRef.current;
    if (depth) {
      navigate(-depth);
      return;
    }
    // Opened from a link: no panel entry was pushed here, so close without leaving the page.
    setSearchParams(
      (previous) => {
        const next = new URLSearchParams(previous);
        next.delete(DETAIL_PARAM);
        return next;
      },
      { replace: true },
    );
  }, [navigate, setSearchParams]);

  const empty = stack.length === 0;
  useEffect(() => {
    if (!empty) return;
    const target = returnFocus.current;
    returnFocus.current = null;
    if (target?.isConnected) target.focus();
  }, [empty]);

  return useMemo(
    () => ({ stack, current: stack.at(-1), open, replace, back, close, pending, restore }),
    [stack, open, replace, back, close, pending, restore],
  );
}
