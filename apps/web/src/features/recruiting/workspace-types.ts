import type { RecruitingCandidateSelection } from "@rakazo/contracts";
import type {
  MemoryDocument,
  ReadRecruitingSourceInput,
  RecruitingCandidate,
  RecruitingCandidateFeedbackSelection,
  RecruitingCrmDataInput,
} from "@rakazo/contracts";
import type { ReactNode } from "react";
import type { RecruitingReadCache } from "../../shared/recruiting-read-cache";
import type { RecruitingPanelState } from "../../shared/right-panel-state";
import type { rpc } from "../../shared/rpc";
import type { ShortlistWeekFilter } from "./dashboard-drilldown";
import type { SchedulingPlanHandoff } from "./SchedulingPlan";
import type { RecruitingWorkspaceView } from "../chat/RecruitingNavigation";

export type CrmBrowseSelection = Pick<
  Extract<RecruitingCrmDataInput, { operation: "candidates" }>,
  "serverId" | "serverRevision" | "organizationId" | "crmRoleId"
>;

export type CrmReplyDraftContext = {
  threadId: string;
  candidateId: string;
  candidateName?: string;
  candidateEmail?: string | null;
  email: {
    sender: string | null;
    recipients: string[];
    subject: string | null;
    date: string | null;
  };
  source: { serverId: string; serverRevision: number; organizationId: string };
  crmRoleId?: string;
};

export type CandidateDiscussionContext = Pick<
  RecruitingCandidate,
  "name" | "title" | "company" | "linkedinUrl" | "resumeUrl"
> & {
  threadId: string;
  roleTitle: string;
  roleVersion?: number;
  roleId?: string;
  roleRevisionId?: string;
  candidateKey?: string;
  candidateRevision?: number;
  intent?: "email_draft";
};

export type CandidateFeedback = {
  choice: RecruitingCandidateFeedbackSelection["choice"];
  reason: string;
  recipientBotId?: string;
};

export type RecruitingWorkspaceRead = {
  threadId: string;
  refreshSignal: number;
  workspace?: Awaited<ReturnType<typeof rpc.recruiting.getWorkspace>>;
};

export type Props = {
  /** Opens the existing role chat with draft context; never dispatches an external action. */
  onAskChat?: (text: string, selection?: RecruitingCandidateSelection) => void;
  /** Attaches the recruiter's own candidate list to the role chat, ready for them to send. */
  onImportFile?: (files: FileList) => void;
  /** Sends the role the recruiter's request to add one person (LinkedIn link or by hand). */
  onAddCandidate?: (message: string) => void;
  /** Fresh only for the Shell navigation and refresh generation that performed the read. */
  workspaceRead?: RecruitingWorkspaceRead;
  shortlistWeekFilter?: ShortlistWeekFilter;
  onClearShortlistWeekFilter?: () => void;
  onReviewSchedulingPlan?: (handoff: SchedulingPlanHandoff) => void;
  /** The thread is this CRM role's own conversation, so its agent results share the workbench. */
  roleConversation?: boolean;
  /** The role conversation's own Sequence, Inbox or Interview view, shown above its CRM history. */
  correspondence?: ReactNode;
  crmBrowse?: {
    selection: CrmBrowseSelection;
    view: RecruitingWorkspaceView;
    candidateId?: string;
    onSelectCandidate: (id: string, view?: RecruitingWorkspaceView) => void;
    onStartRecruiting?: (description: string) => void;
    onDraftReply?: (context: CrmReplyDraftContext) => void;
  };
  threadId: string;
  botId?: string;
  groupId?: string;
  readCache?: RecruitingReadCache;
  readCacheScope?: string;
  refreshSignal?: number;
  onClose: () => void;
  onBrowseCandidates?: () => void;
  showDiagnostics?: boolean;
  presentation?: "panel" | "workspace";
  /** Right under the candidate lists' title: the role's request status or its first-round review. */
  headerLead?: ReactNode;
  summary?: "brief" | "feedback";
  view?: "results" | "shortlist" | "contacts";
  tab?: RecruitingPanelState["tab"];
  onTabChange?: (tab: RecruitingPanelState["tab"]) => void;
  onDiscussCandidate?: (candidate: CandidateDiscussionContext) => void;
  candidateFeedbackRecipients?: { id: string; name: string }[];
  onCandidateFeedback?: (
    candidate: CandidateDiscussionContext,
    feedback: CandidateFeedback,
    clientNonce: string,
  ) => Promise<boolean>;
};
export type SourceReadTarget = Omit<ReadRecruitingSourceInput, "sourceRefId">;
export type SourceContent = Awaited<ReturnType<typeof rpc.recruiting.readSource>>;
export type Snapshot = {
  workspace: Awaited<ReturnType<typeof rpc.recruiting.getWorkspace>>;
  research: Awaited<ReturnType<typeof rpc.recruiting.listResearch>>;
  documents: MemoryDocument[];
};
