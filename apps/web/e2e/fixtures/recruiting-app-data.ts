import { createServer, type ServerResponse } from "node:http";
import { fileURLToPath } from "node:url";
import type { Page } from "@playwright/test";
import type {
  AppBootstrap,
  RecruitingCandidate,
  RecruitingCandidateReport,
  RecruitingRequestProgress,
  RecruitingRoleRevision,
  RecruitingSchedulingPlan,
  RecruitingSourceRef,
  SidebarBotState,
} from "@rakazo/contracts";
import { accountItem, accountRolesData } from "./recruiting-account-data";

// Offline synthetic records for the actual App/Shell routes. No provider calls or data.
export const appGroupId = "fixture-group";
export const appRoleId = "fixture-role";
export const checkedAt = "2026-10-23T12:00:00Z";
const source = {
  serverId: "fixture-crm",
  serverRevision: 1,
  name: "CRM",
  organizationId: "00000000-0000-4000-8000-000000000001",
};
export const crmTarget = {
  mcpServerId: source.serverId,
  serverRevision: 1,
  organizationId: source.organizationId,
  crmRoleId: "00000000-0000-4000-8000-000000000002",
  crmClientId: "00000000-0000-4000-8000-000000000003",
  clientLabel: "Example Labs",
  roleLabel: "Staff Platform Engineer",
};
export const role = {
  id: appRoleId,
  spaceId: "fixture-space",
  userId: "fixture-user",
  sourceThreadId: "fixture-thread",
  title: crmTarget.roleLabel,
  revision: 1,
  currentRevisionId: "fixture-revision",
};
const criterionSource: RecruitingSourceRef = {
  id: "fixture-role-source",
  kind: "original_material",
  anchor: { kind: "message", messageId: "fixture-role-message", locator: "text:0" },
  readState: "read",
  readAt: checkedAt,
  quote: "The role requires C++ production systems experience.",
};
export const revision: RecruitingRoleRevision = {
  id: "fixture-revision",
  roleId: role.id,
  revision: 1,
  sourceRefs: [criterionSource],
  brief: {
    fields: [],
    questions: [],
    rules: [
      {
        criterionId: "R4",
        origin: "user_instruction",
        effect: "flag",
        sourceRefIds: [criterionSource.id],
      },
    ],
    searchFilters: [],
  },
  criteria: [
    {
      id: "R4",
      priority: "hard",
      expression: { kind: "atom", id: "cpp", statement: "C++ production systems" },
      sourceRefs: [criterionSource],
      definitionQuestions: [],
    },
  ],
  preferences: [],
  definitionQuestions: [],
  createdAt: checkedAt,
};
const evidenceUrl = "https://evidence.example.test/avery";
export const people = ["Avery Example", "Blake Sample", "Casey Placeholder"].map((name, index) => ({
  candidateId: `00000000-0000-4000-8000-0000000000a${index}`,
  name,
  email: `${["avery", "blake", "casey"][index]}@example.test`,
  phone: null,
  linkedinUrl: `https://www.linkedin.com/in/synthetic-profile-${index}`,
  location: index === 1 ? "Example Metropolitan Region" : "Remote · Example City",
  title: index === 0 ? "Staff Platform Engineer" : "Software Engineer",
  company: index === 2 ? null : "Example Labs",
  profile: null,
  stage: index === 0 ? "Interview" : "screening",
  contactStatus: "email_found",
  outreachStatus: index === 0 ? "replied" : "not_contacted",
  roleSpecId: crmTarget.crmRoleId,
  legacyClientLabel: crmTarget.clientLabel,
  legacyRoleLabel: crmTarget.roleLabel,
}));
export const candidates: RecruitingCandidate[] = people.map((person, index) => ({
  roleId: appRoleId,
  candidateKey: `fixture-${index}`,
  name: person.name,
  title: person.title,
  company: person.company,
  location: person.location,
  linkedinUrl: person.linkedinUrl,
  resumeUrl: null,
  evidenceUrls: [evidenceUrl],
  issues: [],
  shortlisted: index === 0,
  shortlistedAt: index === 0 ? checkedAt : null,
  decision: null,
  decisionReason: null,
  decisionAt: null,
  revision: 0,
  discoveryCount: 1,
  firstDiscoveredAt: checkedAt,
  lastDiscoveredAt: checkedAt,
  crm: null,
  latestSource: {
    providerTaskId: "fixture-task",
    roleRevisionId: revision.id,
    effectId: "fixture-effect",
    rowIndex: index,
    artifactRef: { artifactId: "fixture-artifact", sha256: "a".repeat(64) },
    requestCursor: null,
    outputId: null,
    observedAt: checkedAt,
    report: {
      sourceUrls: [evidenceUrl],
      fields:
        index === 2
          ? []
          : [
              {
                label: "Profile photo URL",
                value: "https://assets.example.test/profile-photo.svg",
                sourceUrls: [evidenceUrl],
              },
              { label: "Current company", value: "Example Labs", sourceUrls: [evidenceUrl] },
              {
                label: "Company logo URL",
                value: "https://assets.example.test/company-logo.svg",
                sourceUrls: [evidenceUrl],
              },
              {
                label: "Company website",
                value: "https://company.example.test/about",
                sourceUrls: [evidenceUrl],
              },
              { label: "School", value: "Example University", sourceUrls: [evidenceUrl] },
              {
                label: "School logo URL",
                value: "https://assets.example.test/school-logo.svg",
                sourceUrls: [evidenceUrl],
              },
              {
                label: "School website",
                value: "https://school.example.test",
                sourceUrls: [evidenceUrl],
              },
              {
                label: "Go distributed systems",
                value: "match",
                providerStatus: "match",
                evidence: "Built Go services and a PostgreSQL-backed event system at Example Labs.",
                sourceUrls: [evidenceUrl],
              },
              {
                label: "Production Rust",
                value: "unclear",
                providerStatus: "unclear",
                evidence:
                  "No evidence of production Rust use; a personal Rust prototype is described.",
                sourceUrls: [evidenceUrl],
              },
              {
                label: "People management",
                value: "miss",
                providerStatus: "miss",
                evidence: "The supplied profile explicitly describes no direct reports.",
                sourceUrls: [evidenceUrl],
              },
              {
                label: "Requirements assessment",
                value:
                  "R4: Partial match - C++ prototyping is described, but deployment scale is not stated.\nR5: Unknown - No supplied source describes this requirement.",
                sourceUrls: [evidenceUrl],
              },
              {
                label: "Experience",
                value:
                  "Staff Engineer at Example Labs, Jan 2022–Present, Remote\nEngineer at Sample Systems, Jan 2018–Dec 2021",
                sourceUrls: [evidenceUrl],
              },
              {
                label: "Education",
                value: "Example University, BS Computer Science, 2014–2018",
                sourceUrls: [evidenceUrl],
              },
              {
                label: "Skills",
                value: "Go, Rust, C++, PostgreSQL, Kotlin",
                sourceUrls: [evidenceUrl],
              },
              {
                label: "Concern",
                value: "No evidence of production Rust use.",
                sourceUrls: [evidenceUrl],
              },
            ],
    },
  },
}));
const mail = [
  {
    id: "reply-avery",
    providerMessageId: "provider-reply",
    threadId: "thread-avery",
    candidateId: people[0]!.candidateId,
    direction: "received",
    sender: people[0]!.email,
    recipients: ["recruiter@example.test"],
    subject: "Re: Platform role",
    body: "Thanks for reaching out. Tuesday afternoon works for a conversation.\n\nAvery",
    date: "2026-10-23T11:00:00Z",
    partial: false,
  },
  {
    id: "followup-avery",
    providerMessageId: "provider-followup",
    threadId: "thread-avery",
    candidateId: people[0]!.candidateId,
    direction: "sent",
    sender: "recruiter@example.test",
    recipients: [people[0]!.email],
    subject: "Platform role",
    body: "Would Tuesday or Wednesday work for an introductory conversation?",
    date: "2026-10-22T09:00:00Z",
    partial: false,
  },
  {
    id: "intro-avery",
    providerMessageId: "provider-intro",
    threadId: "thread-avery",
    candidateId: people[0]!.candidateId,
    direction: "sent",
    sender: "recruiter@example.test",
    recipients: [people[0]!.email],
    subject: "Platform role",
    body: "Your Go systems experience may be relevant to our platform role.",
    date: "2026-10-20T09:00:00Z",
    partial: false,
  },
  {
    id: "mail-blake",
    providerMessageId: "provider-blake",
    threadId: "thread-blake",
    candidateId: people[1]!.candidateId,
    direction: "received",
    sender: people[1]!.email,
    recipients: ["recruiter@example.test"],
    subject: "Availability next week",
    body: "I can share availability next week.",
    date: "2026-10-22T10:00:00Z",
    partial: false,
  },
];
const bot: AppBootstrap["bots"][number] = {
  id: "fixture-bot",
  spaceId: "fixture-space",
  name: "Main",
  title: "Recruiter",
  description: "",
  instructions: "",
  color: "ink",
  notifyOnFinish: false,
  pinned: false,
  sectionId: null,
  archivedAt: null,
  unread: false,
  parentBotId: null,
  memoryScope: null,
  threadId: "fixture-bot-thread",
  preview: "",
  status: "idle",
  runErrorId: null,
  computerMode: "team",
  updatedAt: checkedAt,
  createdAt: checkedAt,
  voiceId: null,
  autoSpeak: false,
  modelProvider: null,
  modelId: null,
  thinkingLevel: null,
  teamChatAmbientEnabled: false,
  teamChatRules: "",
  disabledBuiltinTools: [],
  webhookConfigured: false,
  spawnKey: null,
};
const group: AppBootstrap["groups"][number] = {
  id: appGroupId,
  roleId: appRoleId,
  spaceId: "fixture-space",
  name: crmTarget.roleLabel,
  pinned: false,
  sectionId: null,
  archivedAt: null,
  members: [{ botId: bot.id, name: bot.name, color: "ink", status: "idle" }],
  threadId: "fixture-thread",
  preview: "",
  unread: false,
  createdAt: checkedAt,
  updatedAt: checkedAt,
};
const snapshot = {
  threadId: group.threadId,
  groupId: group.id,
  groupName: group.name,
  members: group.members,
  cursor: 0,
  messages: [],
  olderCursor: null,
  run: null,
};
const bootstrap: AppBootstrap = {
  me: {
    userId: "fixture-user",
    spaceId: "fixture-space",
    name: "Example Recruiter",
    email: "recruiter@example.test",
    isDeploymentOwner: false,
    needsModel: false,
    defaultProvider: null,
    defaultModel: null,
    hostCredentialProvider: null,
    hostCredentialSource: null,
    computerHost: null,
    canChooseHostComputer: false,
    sandboxProvider: "none",
    avatarStyle: "organic",
    billingEnabled: false,
    ticketBoardEnabled: false,
  },
  bots: [bot],
  groups: [group],
  botSections: [],
  archivedBots: [],
  archivedGroups: [],
  thread: snapshot,
  routines: [],
  spaces: [
    {
      id: "fixture-space",
      name: "Recruiting",
      isDefault: true,
      hasContent: true,
      bots: [bot],
      groups: [group],
      externalConversations: [],
      botSections: [],
    },
  ],
};

const otherGroup = {
  ...group,
  id: "fixture-other-group",
  roleId: "fixture-other-role",
  name: "Design Engineer",
  threadId: "fixture-other-thread",
};
const otherRole = {
  ...role,
  id: "fixture-other-role",
  sourceThreadId: otherGroup.threadId,
  title: otherGroup.name,
  currentRevisionId: "fixture-other-revision",
};
const otherRevision = { ...revision, roleId: otherRole.id, id: otherRole.currentRevisionId };
const firstRole = role;
const firstRevision = revision;

/** An open loopback HTTP response carries frames in the same oRPC format as spaces.subscribe. */
export async function mockLiveSearchResults(page: Page) {
  const sockets = new Set<ServerResponse>();
  const sendFrame = (socket: ServerResponse, frame: SidebarBotState) =>
    socket.write(`event: message\ndata: ${JSON.stringify({ json: frame })}\n\n`);
  const server = createServer((req, response) => {
    const account = req.url === "/rpc/spaces/subscribe";
    if ((!account && req.url !== "/rpc/threads/subscribe") || req.method !== "POST") {
      response.writeHead(404).end();
      return;
    }
    response.writeHead(200, {
      "content-type": "text/event-stream",
      "cache-control": "no-cache",
      "access-control-allow-origin": new URL(page.url()).origin,
      "access-control-allow-credentials": "true",
    });
    response.write(": connected\n\n");
    if (!account) return;
    // As on spaces.subscribe, reconnect opens with the current group, not past change hints.
    sendFrame(response, groupFrame());
    sockets.add(response);
    response.once("close", () => sockets.delete(response));
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  page.once("close", () => {
    server.closeAllConnections();
    server.close();
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Missing account stream port");
  const emptyProgress: RecruitingRequestProgress = {
    requestId: "live-search",
    target: 1,
    counted: 0,
    remaining: 1,
    shortlistedCount: 0,
    stopped: false,
  };
  const liveSearch = {
    streamOrigin: `http://127.0.0.1:${address.port}`,
    rows: [] as RecruitingCandidate[],
    progress: emptyProgress,
    otherProgress: { ...emptyProgress, requestId: "other-search", target: 2, remaining: 2 },
  };
  let updatedAt = checkedAt;
  const groupFrame = (): SidebarBotState => ({
    groupId: group.id,
    progress: liveSearch.progress,
    searching: !!liveSearch.progress.sourceProgress,
    updatedAt,
  });
  const fixture = await mockRecruitingApp(page, { nativeScheduling: true, liveSearch });
  return {
    ...fixture,
    otherGroup,
    subscriberCount: () => sockets.size,
    disconnect: () => server.closeAllConnections(),
    writeResults(rows: RecruitingCandidate[], progress: RecruitingRequestProgress) {
      updatedAt = new Date().toISOString();
      liveSearch.rows = rows;
      liveSearch.progress = progress;
    },
    announce() {
      const frames: SidebarBotState[] = [
        { recruiting: { roleId: role.id }, updatedAt },
        groupFrame(),
      ];
      for (const socket of sockets) for (const frame of frames) sendFrame(socket, frame);
    },
  };
}

export async function mockRecruitingApp(
  page: Page,
  options: {
    locale?: string;
    scheduling?: boolean;
    nativeScheduling?: boolean;
    emptyCalendar?: boolean;
    emptyMail?: boolean;
    multipleCampaigns?: boolean;
    sequenceDraft?: boolean;
    calendarStatus?: "booked" | "pending";
    candidateReport?: RecruitingCandidateReport;
    sourcedCandidates?: () => RecruitingCandidate[];
    workingRole?: boolean;
    roleNeedsInput?: boolean;
    unboundChat?: boolean;
    searchProgress?: RecruitingRequestProgress;
    kruitHandoff?: boolean;
    deliveredRole?: { current?: { id: string; name: string } };
    liveSearch?: {
      streamOrigin: string;
      rows: RecruitingCandidate[];
      progress: RecruitingRequestProgress;
      otherProgress: RecruitingRequestProgress;
    };
  } = {},
) {
  const recruiterBots = options.deliveredRole
    ? [...bootstrap.bots, { ...bot, id: "fixture-sourcer", name: "Sourcer", threadId: "sourcer-thread" }]
    : bootstrap.bots;
  const roleGroups = bootstrap.groups.map((item) => ({
    ...item,
    ...(options.deliveredRole && { members: recruiterBots.map(b => ({ botId: b.id, name: b.name, color: b.color, status: b.status })) }),
    ...(options.workingRole && { working: true }),
    ...(options.roleNeedsInput && { needsInput: true }),
    ...(options.searchProgress && { progress: options.searchProgress, searching: true }),
  }));
  // Kruit's own conversation, which hands work to the role.
  const kruitGroup = {
    ...group,
    id: "recruiting-global-fixture",
    roleId: undefined,
    name: "Kruit",
    threadId: "fixture-kruit-thread",
  };
  const baseGroups = [
    ...roleGroups,
    ...(options.kruitHandoff ? [kruitGroup] : []),
    ...(options.unboundChat
      ? [
          {
            ...group,
            roleId: undefined,
            id: "old-chat",
            threadId: "old-thread",
            name: "New role",
            preview: "A saved message.",
          },
        ]
      : []),
  ];
  const initialSnapshot: NonNullable<AppBootstrap["thread"]> = options.sequenceDraft
    ? {
        ...snapshot,
        cursor: 1,
        messages: [
          {
            id: "fixture-draft-message",
            threadId: snapshot.threadId,
            seq: 1,
            role: "user",
            createdAt: checkedAt,
            blocks: [
              {
                kind: "file",
                artifactId: "fixture-sequence-draft",
                name: "sequence.json",
                mimeType: "application/json",
                size: 1,
              },
            ],
          },
        ],
      }
    : options.kruitHandoff
      ? {
          ...snapshot,
          cursor: 1,
          messages: [
            {
              id: "fixture-kruit-brief",
              threadId: snapshot.threadId,
              seq: 1,
              role: "user",
              createdAt: checkedAt,
              blocks: [
                {
                  kind: "bot_message_received",
                  fromBotId: "fixture-kruit-bot",
                  fromBotName: "Kruit",
                  text: "Goal: find five more platform engineers.",
                  intent: "request",
                  returnThreadId: kruitGroup.threadId,
                  returnToMessageId: "fixture-kruit-echo",
                },
              ],
            },
          ],
        }
      : snapshot;
  const plans: RecruitingSchedulingPlan[] = [];
  const unknown: string[] = [];
  const calls: { method: string; input: Record<string, unknown> }[] = [];
  const views: Record<string, unknown>[] = [];
  await page.addInitScript((locale) => {
    localStorage.setItem("rakazo.uiAppearance", "light");
    localStorage.setItem("rakazo.uiLocale", locale);
    localStorage.setItem("rakazo:space-id", "fixture-space");
  }, options.locale ?? "en");
  const inboxCursors = new Map<string, { lastReadAt: string | null; unread: boolean }>();
  const inboxBaseline = new Date(Date.parse(checkedAt) - 60_000).toISOString();
  const mailKey = (email: {
    sourceId: string;
    crm?: { organizationId: string } | null;
    eaccount?: string | null;
    providerThreadId?: string | null;
    id: string;
  }) =>
    email.eaccount && email.providerThreadId
      ? JSON.stringify([
          email.sourceId,
          email.crm?.organizationId ?? null,
          email.eaccount,
          email.providerThreadId,
        ])
      : `message:${email.id}`;
  const fixtureAccountItem = (role: ReturnType<typeof accountRolesData>[number]) => {
    const item = accountItem(role, 0);
    if (options.emptyCalendar && item.correspondence) item.correspondence.events = [];
    if (options.emptyMail && item.correspondence) item.correspondence.emails = [];
    if (!options.nativeScheduling && item.candidates) item.candidates.crmStatus = "ok";
    if (item.workspace)
      item.workspace.crmTarget = options.nativeScheduling
        ? null
        : { bindingEffectId: "fixture-binding", target: crmTarget };
    if (options.scheduling) item.scheduling = { plans, slots: [], partial: false };
    if (options.scheduling && item.correspondence?.emails[0]) {
      const email = item.correspondence.emails[0];
      email.snippet = false;
      email.sourceId = options.nativeScheduling ? "fixture-native-mail" : source.serverId;
      email.savedRead = options.nativeScheduling
        ? {
            messageId: "fixture-message",
            linkedRunId: "fixture-run",
            effectId: "fixture-read",
          }
        : null;
      if (!options.nativeScheduling) {
        email.crm = {
          serverRevision: source.serverRevision,
          organizationId: source.organizationId,
          crmRoleId: crmTarget.crmRoleId,
          candidateId: people[0]!.candidateId,
          threadId: email.providerThreadId ?? null,
          direction: "received",
        };
        if (item.candidates?.items[0])
          item.candidates.items[0] = {
            ...item.candidates.items[0],
            key: `crm:${people[0]!.candidateId}`,
            sourced: null,
            crm: {
              serverId: source.serverId,
              organizationId: source.organizationId,
              candidateId: people[0]!.candidateId,
              stage: people[0]!.stage,
              contactStatus: people[0]!.contactStatus,
              outreachStatus: people[0]!.outreachStatus,
            },
          };
      }
    }
    if (options.multipleCampaigns && item.campaign)
      item.campaigns = [
        item.campaign,
        {
          ...item.campaign,
          campaign: item.campaign.campaign
            ? {
                ...item.campaign.campaign,
                id: "fixture-second-campaign",
                name: "Platform follow-up",
              }
            : null,
        },
      ];
    return item;
  };
  await page.route("**/*", async (route) => {
    const url = new URL(route.request().url());
    if (
      url.hostname === "assets.example.test" &&
      ["/profile-photo.svg", "/company-logo.svg", "/school-logo.svg"].includes(url.pathname)
    ) {
      return route.fulfill({
        path: fileURLToPath(new URL(`.${url.pathname}`, import.meta.url)),
        contentType: "image/svg+xml",
      });
    }
    if (url.hostname !== "127.0.0.1" && url.hostname !== "localhost") {
      // Existing global font import is intentionally offline; no candidate data leaves the test.
      if (url.hostname === "fonts.googleapis.com")
        return route.fulfill({ body: "", contentType: "text/css" });
      return route.abort("blockedbyclient");
    }
    if (url.pathname === "/api/auth/get-session")
      return route.fulfill({
        json: {
          user: {
            id: "fixture-user",
            name: "Example Recruiter",
            email: "recruiter@example.test",
            emailVerified: true,
            image: null,
            createdAt: checkedAt,
            updatedAt: checkedAt,
          },
          session: {
            id: "fixture-session",
            userId: "fixture-user",
            token: "synthetic-only",
            expiresAt: "2099-01-01T00:00:00Z",
            createdAt: checkedAt,
            updatedAt: checkedAt,
          },
        },
      });
    if (url.pathname === "/api/auth/capabilities")
      return route.fulfill({
        json: {
          passwordAuth: true,
          sso: null,
          passwordReset: false,
          resetUrl: null,
          billing: false,
        },
      });
    if (!url.pathname.startsWith("/rpc/")) return route.continue();
    let method = url.pathname.slice(5);
    let input = (route.request().postDataJSON()?.json ?? {}) as Record<string, unknown>;
    calls.push({ method, input });
    const command = input.command as { action?: string; candidateKey?: string } | undefined;
    const live = options.liveSearch;
    if (live && (method === "spaces/subscribe" || method === "threads/subscribe"))
      return route.continue({ url: `${live.streamOrigin}${url.pathname}` });
    const other =
      !!live &&
      (input.groupId === otherGroup.id ||
        input.roleId === otherRole.id ||
        input.threadId === otherGroup.threadId);
    const role = other ? otherRole : firstRole;
    const revision = other ? otherRevision : firstRevision;
    const progress = live ? (other ? live.otherProgress : live.progress) : options.searchProgress;
    const delivered = options.deliveredRole?.current;
    const newRole = delivered && { ...group, id: delivered.id, name: delivered.name,
      roleId: "new-role-id", threadId: "new-role-thread" };
    const groups = live
      ? [
          { ...group, progress: live.progress, searching: !!live.progress.sourceProgress },
          { ...otherGroup, progress: live.otherProgress },
        ]
      : newRole ? [newRole, ...baseGroups] : baseGroups;
    const spaces = bootstrap.spaces.map((space) => ({ ...space, groups }));
    const requestedSnapshot = newRole && input.groupId === newRole.id
      ? { ...snapshot, groupId: newRole.id, threadId: newRole.threadId, groupName: newRole.name }
      : options.sequenceDraft && (input.botId === bot.id || input.threadId === bot.threadId)
        ? {
            threadId: bot.threadId!,
            botId: bot.id,
            cursor: 0,
            messages: [],
            olderCursor: null,
            run: null,
          }
        : other
          ? {
              ...snapshot,
              threadId: otherGroup.threadId,
              groupId: otherGroup.id,
              groupName: otherGroup.name,
            }
          : initialSnapshot;
    if (method === "recruiting/overview") {
      const role = accountRolesData()[0]!;
      return route.fulfill({
        contentType: "text/event-stream",
        body: `${[
          {
            kind: "role",
            role: {
              groupId: role.groupId,
              roleId: role.id,
              shortlisted: 1,
              shortlistedDates: [checkedAt],
              contacted: 3,
              replied: 1,
              interested: 1,
              incomplete: false,
              bookings: options.emptyCalendar
                ? []
                : accountItem(role, 0).correspondence!.events.map((event) => ({
                    ...event,
                    title: "Avery · Platform interview",
                    status: options.calendarStatus ?? "booked",
                  })),
              bookingUnknown: false,
            },
          },
          { kind: "done" },
        ]
          .map((event) => `event: message\ndata: ${JSON.stringify({ json: event })}\n\n`)
          .join("")}event: done\ndata: {}\n\n`,
      });
    }
    if (method === "threads/subscribe" || method === "spaces/subscribe") {
      await new Promise<void>((resolve) => page.once("close", () => resolve()));
      return;
    }
    const viewInput = method === "recruiting/readView" ? input : undefined;
    if (viewInput) {
      method =
        viewInput.kind === "candidates" ? "recruiting/listCandidates" : "recruiting/listResearch";
      input = { ...((viewInput.query as Record<string, unknown>) ?? {}), roleId: viewInput.roleId };
    }
    let value: unknown;
    if (method === "recruiting/globalInbox" || method === "recruiting/globalInboxSummary") {
      const roles = accountRolesData();
      const rows = roles.slice(0, 1).flatMap((role) => {
        const item = fixtureAccountItem(role);
        return (item.correspondence?.emails ?? []).map((email) => ({
          roleId: role.id,
          key: mailKey(email),
          email,
          latestIncomingAt: email.direction === "received" ? email.date : null,
          person: item.candidates?.items.find((person) => person.email === email.sender) ?? null,
        }));
      });
      const isUnread = (row: (typeof rows)[number]) => {
        const state = inboxCursors.get(row.key);
        return (
          !!row.latestIncomingAt &&
          (state?.unread ||
            Date.parse(row.latestIncomingAt) > Date.parse(state?.lastReadAt ?? inboxBaseline))
        );
      };
      const filtered = rows.filter(
        (row) =>
          (!input.roleId || row.roleId === input.roleId) &&
          (!input.thread ||
            (row.roleId === (input.thread as { roleId: string }).roleId &&
              row.key === (input.thread as { key: string }).key)) &&
          (!input.unreadOnly || isUnread(row)) &&
          (input.state !== "needs_reply" || !!row.latestIncomingAt) &&
          (input.state !== "awaiting" || !row.latestIncomingAt) &&
          // The fixture's mail service marks the first person who wrote interested; nobody
          // emailed has a later email queued.
          (input.state !== "interested" || row === rows.find((item) => item.latestIncomingAt)) &&
          input.state !== "scheduled" &&
          (!input.query ||
            [row.email.subject, row.email.sender, row.email.body].some((value) =>
              value?.toLowerCase().includes(String(input.query).toLowerCase()),
            )),
      );
      value = {
        roles,
        ...(input.state === "scheduled"
          ? {
              queued: [
                { roleId: roles[0]!.id, email: "grace@example.com", nextAt: "2026-12-14T15:00:00.000Z" },
              ],
            }
          : {}),
        items: filtered.slice(0, Number(input.limit ?? 30)),
        nextCursor: null,
        total: filtered.length,
        unread: {
          count: rows.filter(isUnread).length,
          unknownThreads: 0,
          scope: "indexed_stored_mail",
        },
        coverage: {
          importsComplete: true,
          crmComplete: true,
          native: "observed",
          providerComplete: false,
          checkedAt,
        },
      };
      if (method === "recruiting/globalInboxSummary") {
        const summary = value as { unread: unknown; coverage: unknown };
        value = { unread: summary.unread, coverage: summary.coverage };
      }
    } else if (method === "recruiting/inboxReadState") {
      value = {
        initializedAt: inboxBaseline,
        items: (
          input.threads as {
            sourceId: string;
            organizationId: string | null;
            mailbox: string;
            threadId: string;
          }[]
        ).flatMap((thread) => {
          const key = JSON.stringify([
            thread.sourceId,
            thread.organizationId,
            thread.mailbox,
            thread.threadId,
          ]);
          const state = inboxCursors.get(key);
          return state ? [{ key, ...state }] : [];
        }),
      };
    } else if (method === "recruiting/markInboxThread") {
      const thread = input.thread as {
        sourceId: string;
        organizationId: string | null;
        mailbox: string;
        threadId: string;
      };
      const key = JSON.stringify([
        thread.sourceId,
        thread.organizationId,
        thread.mailbox,
        thread.threadId,
      ]);
      const prior = inboxCursors.get(key);
      inboxCursors.set(key, {
        lastReadAt: input.unread
          ? (prior?.lastReadAt ?? null)
          : new Date(
              Math.max(
                Date.parse(prior?.lastReadAt ?? inboxBaseline),
                Date.parse(String(input.observedIncomingAt)),
              ),
            ).toISOString(),
        unread: !!input.unread,
      });
      value = { ok: true };
    } else if (method === "recruiting/crmSyncedRoles") {
      value = { items: [] };
    } else if (method === "recruiting/sentPeople") {
      const role = accountRolesData()[0];
      const people = [
        {
          email: "ada@example.com",
          name: "Ada Lovelace",
          status: "replied",
          lastSentAt: "2026-12-10T15:00:00.000Z",
          lastReplyAt: "2026-12-11T09:30:00.000Z",
          nextAt: null,
          interested: true,
        },
        {
          email: "grace@example.com",
          name: null,
          status: "waiting",
          lastSentAt: null,
          lastReplyAt: null,
          nextAt: "2026-12-14T15:00:00.000Z",
          interested: false,
        },
      ];
      value = {
        items: people
          .filter(() => !input.roleId || input.roleId === role?.id)
          .filter((person) => !input.status || person.status === input.status)
          .filter((person) => !input.interested || person.interested)
          .map((person) => ({
            ...person,
            roleId: role?.id ?? null,
            roleTitle: role?.title ?? null,
            roleArchived: false,
            observedAt: "2026-12-12T09:00:00.000Z",
          })),
        nextOffset: null,
        counts: { emailed: 1, waiting: 1, replied: 1, interested: 1 },
      };
    } else if (method === "recruiting/accountView") {
      const roles = accountRolesData().slice(0, 1);
      const selected = roles.filter((role) => !input.roleId || input.roleId === role.id);
      const items = selected.map(fixtureAccountItem);
      value = { roles, items, nextCursor: null };
    } else if (method === "bootstrap")
      value = { ...bootstrap, bots: recruiterBots, groups, spaces, thread: other ? requestedSnapshot : initialSnapshot };
    else if (method === "me") value = bootstrap.me;
    else if (method === "links/companySite") value = { host: null };
    else if (method === "links/companySites")
      value = { sites: (input.names as string[]).map(() => ({ host: null })) };
    else if (method === "bots/page")
      value = { items: input.archived ? [] : recruiterBots, nextOffset: null };
    else if (method === "groups/page")
      value = { items: input.archived ? [] : groups, nextOffset: null };
    else if (method === "spaces/list")
      value = {
        spaces,
        current: {
          id: "fixture-space",
          bots: recruiterBots,
          groups,
          botSections: [],
        },
      };
    else if (method === "recruiting/calibrationRound")
      value = {
        roleId: role.id,
        round: null,
        ...(progress && { progress }),
      };
    else if (method === "threads/get") value = requestedSnapshot;
    else if (method === "threads/head")
      value = { threadId: requestedSnapshot.threadId, cursor: requestedSnapshot.cursor };
    else if (method === "threads/messages")
      value = {
        threadId: other ? otherGroup.threadId : snapshot.threadId,
        messages: other ? [] : initialSnapshot.messages,
        olderCursor: null,
      };
    else if (method === "threads/markRead") value = { ok: true };
    else if (method === "threads/send") value = { runId: "run-reply", messageId: "message-reply" };
    else if (method === "artifacts/get" && options.sequenceDraft)
      value = {
        contentBase64: Buffer.from(
          JSON.stringify({
            kind: "wekruit.outreach-sequence",
            version: 1,
            roleTitle: "Platform Engineer",
            recipients: [
              {
                name: "Avery",
                email: "avery@example.test",
                linkedinUrl: null,
                steps: [{ dayOffset: 0, subject: "A role", body: "Original saved draft" }],
              },
            ],
          }),
        ).toString("base64"),
      };
    else if (
      [
        "agentSkills/list",
        "routines/list",
        "skills/list",
        "connections/list",
        "connections/catalog",
        "mcp/servers/list",
        "mcp/assignments/all",
        "bots/listArchived",
        "groups/listArchived",
        "memory/list",
        "models/credentials",
        "models/list",
      ].includes(method)
    )
      value = [];
    else if (method === "threads/prepare") value = { ok: true };
    else if (method === "voice/status") value = null;
    else if (method === "messaging/status") value = { enabled: false, providers: [] };
    else if (method === "usage/summary") value = { inputTokens: 0, outputTokens: 0, runs: 0 };
    else if (method === "recruiting/getWorkspace")
      value = {
        role,
        revision,
        crmTarget: options.nativeScheduling
          ? null
          : { bindingEffectId: "fixture-binding", target: crmTarget },
      };
    else if (method === "notifications/desktopActivity") value = { ok: true };
    else if (method === "recruiting/workEstimate") value = null;
    else if (method === "recruiting/searchQuality")
      value = { rounds: [], goodExample: 0, notFit: 0 };
    else if (method === "recruiting/listCandidates") {
      const sourceRows = live ? (other ? [] : live.rows) : options.sourcedCandidates?.() ?? candidates;
      const items = sourceRows
        .map((candidate, index) =>
          index === 0 && options.candidateReport && candidate.latestSource
            ? {
                ...candidate,
                latestSource: { ...candidate.latestSource, report: options.candidateReport },
              }
            : candidate,
        )
        .filter(
          (candidate) =>
            (input.shortlisted !== true || candidate.shortlisted) &&
            (!input.rankingGroup || (candidate.ranking?.group ?? "unscored") === input.rankingGroup) &&
            (!input.query ||
              candidate.name?.toLowerCase().includes(String(input.query).toLowerCase())),
        );
      value = {
        roleId: role.id,
        roleRevisionId: revision.id,
        crmTarget: options.nativeScheduling
          ? null
          : { bindingEffectId: "fixture-binding", target: crmTarget },
        items,
        total: items.length,
        nextCursor: null,
        sortAvailability: { rank: false, tier: false, score: false },
        counts: {
          sourceRows: sourceRows.length,
          candidates: sourceRows.length,
          identifiedCandidates: sourceRows.length,
          shortlisted: sourceRows.filter((candidate) => candidate.shortlisted).length,
        },
      };
    } else if (method === "recruiting/roleCandidates")
      value = {
        items: options.nativeScheduling
          ? [
              {
                name: "Avery Example",
                email: "avery@example.test",
                sourced: { candidateKey: "fixture-native-candidate" },
              },
            ]
          : [],
        nextCursor: null,
        total: 3,
        counts: { shortlisted: 1, replied: 1 },
        crmStatus: "ok",
      };
    else if (method === "recruiting/candidateContact" && command?.action === "read")
      value = {
        candidateKey: command.candidateKey,
        addresses: [],
        stoppedAddresses: [],
        stopped: false,
      };
    else if (method === "recruiting/listResearch") value = { observations: [] };
    else if (method === "recruiting/listFeedback") value = [];
    else if (method === "recruiting/listCandidateSources")
      value = {
        roleId: role.id,
        candidateKey: input.candidateKey,
        total: 0,
        nextCursor: null,
        items: [],
      };
    else if (method === "recruiting/focus/list") value = { items: [] };
    else if (method === "recruiting/touches/summary")
      value = { lastEmailedHere: null, otherRoles: [], lastLogged: null, loggedCount: 0 };
    else if (method === "recruiting/notes/list") value = { items: [] };
    else if (method === "recruiting/notes/materials")
      value = { status: "no_archived_materials", items: [] };
    else if (method === "recruiting/notes/resumeHolders") value = { candidateKeys: [] };
    else if (method === "recruiting/reminders/list") value = { items: [], overdueCount: 0 };
    else if (method === "recruiting/profileActivity/list")
      value = {
        items: views
          .filter((entry) => entry.candidateKey === input.candidateKey)
          .map(({ id, at, actorName, roleTitle }) => ({ id, at, actorName, roleTitle })),
        hasMore: false,
      };
    else if (method === "recruiting/profileActivity/recordView") {
      const entry = {
        id: `fixture-view-${views.length}`,
        candidateKey: input.candidateKey,
        roleId: role.id,
        roleTitle: role.title,
        actorUserId: "fixture-user",
        actorName: "Example Recruiter",
        at: checkedAt,
        type: "viewed",
        viewId: input.viewId,
      };
      if (!views.some((previous) => previous.viewId === input.viewId)) views.push(entry);
      value = {
        id: entry.id,
        at: entry.at,
        actorName: entry.actorName,
        roleTitle: entry.roleTitle,
      };
    } else if (method === "recruiting/sequenceDraft")
      value = {
        roleId: appRoleId,
        roleTitle: "Staff Platform Engineer",
        mailboxes: [],
        campaigns: [],
        campaign: null,
      };
    else if (method === "recruiting/roleCampaign")
      value =
        options.multipleCampaigns && !input.campaignId
          ? {
              status: "unavailable",
              serverId: "fixture-campaign-source",
              campaign: null,
              selectionRequired: true,
            }
          : {
              status: "ready",
              serverId: "fixture-campaign-source",
              campaign: {
                id: input.campaignId ?? "fixture-campaign",
                name:
                  input.campaignId === "fixture-second-campaign"
                    ? "Platform follow-up"
                    : "Platform outreach",
                eaccount: "recruiter@example.test",
                status: 1,
                stopOnReply: true,
                observedDetails: {
                  schedules: [
                    {
                      name: "Business hours",
                      from: "09:00",
                      to: "17:00",
                      timezone: "America/New_York",
                      days: { "1": true },
                    },
                  ],
                  sequences: [
                    {
                      steps: [
                        {
                          type: "email",
                          delay: 2,
                          delayUnit: "days",
                          variants: [
                            {
                              subject: "Platform introduction",
                              body: "Observed introduction copy from the selected campaign.",
                            },
                          ],
                        },
                      ],
                    },
                  ],
                },
              },
              leads: [
                {
                  email: people[0]!.email,
                  candidateKey: "fixture-0",
                  status: 1,
                  interestStatus: 1,
                },
              ],
            };
    else if (method === "recruiting/schedulingPlans")
      value = {
        plans,
        partial: false,
        slots: options.scheduling
          ? [
              {
                sourceId: "fixture-calendar",
                sourceRevision: 1,
                provider: "google_calendar",
                availabilityEffectId: "fixture-availability",
                start: "2026-11-01T05:30:00Z",
                end: "2026-11-01T06:00:00Z",
                lengthInMinutes: 30,
                observedAt: checkedAt,
              },
            ]
          : [],
      };
    else if (method === "recruiting/saveSchedulingPlan" && options.scheduling) {
      const plan = {
        ...input,
        id: "fixture-saved-plan",
        createdAt: checkedAt,
        roleTitle: role.title,
        mailSourceId: "fixture-native-mail",
        mailSourceRevision: 1,
        mailRead: {
          effectId: "fixture-read",
          linkedRunId: "fixture-run",
          messageId: "fixture-message",
        },
        bookingStatus: null,
        confirmationStatus: null,
        bookingEffectId: null,
        confirmationEffectId: null,
      } as RecruitingSchedulingPlan;
      plans.push(plan);
      value = plan;
    } else if (method === "recruiting/today/read")
      value = { now: [], later: [], unavailable: [], checkedAt: new Date().toISOString() };
    else if (method === "recruiting/interviewOutcomes/list") value = { items: [] };
    else if (method === "recruiting/correspondence")
      value = {
        roleId: role.id,
        status: "ready",
        checkedAt,
        connectionChanged: false,
        connections: [{ name: "CRM", status: "configured" }],
        emails: options.emptyMail
          ? []
          : mail.map((email) => ({
              ...email,
              sourceId: source.serverId,
              sourceName: "CRM",
              savedRead: options.nativeScheduling
                ? {
                    effectId: "native-read",
                    linkedRunId: "native-run",
                    messageId: "native-message",
                  }
                : null,
              unread: email.id === "reply-avery" ? true : email.id === "mail-blake" ? null : false,
              step: email.id === "reply-avery" ? "2" : null,
              observedAt: checkedAt,
              snippet: email.partial,
              url: null,
              providerThreadId: email.threadId,
              campaignId: "fixture-campaign",
              eaccount: "recruiter@example.test",
              crm: options.nativeScheduling
                ? undefined
                : {
                    serverRevision: source.serverRevision,
                    organizationId: source.organizationId,
                    crmRoleId: crmTarget.crmRoleId,
                    candidateId: email.candidateId,
                    threadId: email.threadId,
                    campaignId: "fixture-campaign",
                    eaccount: "recruiter@example.test",
                    direction: email.direction,
                  },
            })),
        contacts: [],
        partial: false,
        nextCursor: null,
        events: options.emptyCalendar
          ? []
          : [
              {
                id: "fixture-event",
                roleAssociation: "booking",
                candidateKey: "fixture-0",
                kind: "event",
                title: "Avery · Platform interview",
                start: "2026-10-23T14:00:00Z",
                end: "2026-10-23T14:45:00Z",
                timeZone: "America/New_York",
                status: options.calendarStatus ?? "booked",
                attendees: [people[0]!.email, "recruiter@example.test"],
                location: "Video call",
                url: "https://calendar.example.test/event/fixture",
              },
            ],
      };
    else if (method === "recruiting/crmData") {
      const base = { operation: input.operation, source, checkedAt, offset: 0, nextOffset: null };
      if (input.operation === "memberships")
        value = { operation: "memberships", checkedAt, sources: [] };
      else if (input.operation === "candidates") {
        const items = input.stage
          ? people.filter((person) => person.stage === input.stage)
          : people;
        value = {
          ...base,
          scope: "organization",
          items,
          total: items.length,
          selectedRole: {
            crmRoleId: crmTarget.crmRoleId,
            clientId: crmTarget.crmClientId,
            clientLabel: crmTarget.clientLabel,
            roleLabel: crmTarget.roleLabel,
            summary: "Platform engineering",
            description: "Build reliable distributed services.",
            jdText: null,
            jdUrl: null,
          },
        };
      } else if (input.operation === "roleCampaigns") {
        const campaigns = [
          { id: "fixture-campaign", name: "Platform outreach", status: 1, syncedAt: checkedAt },
          ...(options.multipleCampaigns
            ? [
                {
                  id: "fixture-second-campaign",
                  name: "Platform follow-up",
                  status: 1,
                  syncedAt: checkedAt,
                },
              ]
            : []),
        ];
        const offset = Number(input.offset ?? 0);
        value = {
          ...base,
          scope: "stored_role_campaigns",
          crmRoleId: crmTarget.crmRoleId,
          offset,
          nextOffset: !input.campaignId && options.multipleCampaigns && !offset ? 25 : null,
          items: input.campaignId
            ? campaigns.filter((row) => row.id === input.campaignId)
            : offset
              ? campaigns.slice(1)
              : campaigns.slice(0, 1),
        };
      } else if (input.operation === "campaignLeads")
        value = {
          ...base,
          campaignId: input.campaignId,
          total: 0,
          offset: 0,
          nextOffset: null,
          items: [],
        };
      else if (input.operation === "roleMail")
        value = {
          ...base,
          scope: "stored_role_correspondence",
          crmRoleId: crmTarget.crmRoleId,
          supported: true,
          items: options.emptyMail ? [] : mail,
        };
      else if (input.operation === "mail")
        value = {
          ...base,
          scope: "stored_candidate_correspondence",
          candidateId: input.candidateId,
          items: options.emptyMail
            ? []
            : mail.filter((email) => email.candidateId === input.candidateId),
          nativeCorrespondence: [],
          nextCursor: null,
        };
      else if (input.operation === "candidateDetails")
        value = {
          ...base,
          scope: "stored_candidate_details",
          candidateId: input.candidateId,
          review: null,
          roleTracking: [],
          roleInterests: [],
          campaignAssociations: {
            leadCampaigns: [],
            pipelineCampaign: null,
            offset: 0,
            nextOffset: null,
          },
          outbox: [],
        };
      else if (input.operation === "sequenceStats")
        value = {
          operation: "sequenceStats",
          source,
          checkedAt,
          items: input.candidateIds.includes(people[0]!.candidateId)
            ? [
                {
                  candidateId: people[0]!.candidateId,
                  sequences: 1,
                  opens: 3,
                  replies: 1,
                  lastContactAt: "2026-10-21T15:00:00Z",
                  lastReplyAt: "2026-10-22T09:30:00Z",
                  status: "active",
                  syncedAt: checkedAt,
                },
              ]
            : [],
        };
      else if (input.operation === "important")
        value = { ...base, scope: "organization_candidate_roles", items: [], total: 0 };
      else {
        unknown.push(`${method}:${String(input.operation)}`);
        return route.fulfill({ status: 400, json: { message: "Unmocked fixture operation" } });
      }
    } else {
      unknown.push(method);
      return route.fulfill({ status: 400, json: { message: "Unmocked fixture method" } });
    }
    if (viewInput)
      value = {
        kind: viewInput.kind,
        workspace: {
          role,
          revision,
          crmTarget: options.nativeScheduling
            ? null
            : { bindingEffectId: "fixture-binding", target: crmTarget },
        },
        data:
          viewInput.roleId === role.id && viewInput.roleRevisionId === revision.id ? value : null,
      };
    return route.fulfill({ json: { json: value } });
  });
  return { unknown, calls, views };
}
