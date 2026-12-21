import type { Mock } from "vitest";
import { vi } from "vitest";

const rpcMock = (): Mock => vi.fn();

export const shellApi = {
  plugins: rpcMock(),
  session: {
    data: { user: { id: "user-1", name: "Synthetic recruiter", email: "user@example.test" } },
  },
  bootstrap: rpcMock(),
  me: rpcMock(),
  get: rpcMock(),
  messages: rpcMock(),
  followUp: rpcMock(),
  send: rpcMock(),
  answer: rpcMock(),
  stop: rpcMock(),
  createArtifact: rpcMock(),
  exportConversation: rpcMock(),
  testRun: rpcMock(),
  listRoutines: rpcMock(),
  listAgentSkills: rpcMock().mockResolvedValue([]),
  updateRoutine: rpcMock(),
  listSpaces: rpcMock(),
  createGroup: rpcMock(),
  archiveGroup: rpcMock(),
  restoreGroup: rpcMock(),
  listArchivedGroups: rpcMock(),
  listArchivedBots: rpcMock(),
  archiveBot: rpcMock(),
  updateBot: rpcMock(),
  reorderBots: rpcMock(),
  dropStreams: new Set<(reason: Error) => void>(),
  /** Frames a test sends down the open account stream. */
  accountFeed: new Set<(frame: unknown) => void>(),
  recruiting: {
    newRole: rpcMock(),
    workEstimate: rpcMock().mockResolvedValue(null),
    accountView: rpcMock().mockResolvedValue({ roles: [], items: [], nextCursor: null }),
    candidateContact: rpcMock().mockResolvedValue({
      candidateKey: "",
      addresses: [],
      stopped: false,
    }),
    today: {
      read: rpcMock().mockResolvedValue({
        now: [],
        later: [],
        starredWithoutNextStep: [],
        unavailable: [],
        checkedAt: "2026-11-01T00:00:00.000Z",
      }),
    },
    globalInboxSummary: rpcMock().mockResolvedValue({
      unread: { count: 0, unknownThreads: 0, scope: "indexed_stored_mail" },
      coverage: {
        importsComplete: true,
        crmComplete: true,
        native: "observed",
        providerComplete: false,
        checkedAt: "2026-11-01T00:00:00.000Z",
      },
    }),
    globalInbox: rpcMock().mockResolvedValue({
      roles: [],
      items: [],
      nextCursor: null,
      total: 0,
      unread: { count: 0, unknownThreads: 0, scope: "indexed_stored_mail" },
      coverage: {
        importsComplete: true,
        crmComplete: true,
        native: "observed",
        providerComplete: false,
        checkedAt: "2026-11-01T00:00:00.000Z",
      },
    }),
    contacts: {
      list: rpcMock().mockResolvedValue({ items: [], total: 0, nextCursor: null }),
      facets: rpcMock().mockResolvedValue({ roles: [], statuses: [], tags: [] }),
      updateTags: rpcMock().mockResolvedValue({ ok: true }),
    },
    profileActivity: { recordView: rpcMock() },
    crmData: rpcMock(),
    calibrationRound: rpcMock().mockResolvedValue({ roleId: null, round: null, runId: null }),
    correspondence: rpcMock(),
    getWorkspace: rpcMock(),
    readView: rpcMock(),
    listAssessments: rpcMock(),
    listCandidates: rpcMock(),
    listFeedback: rpcMock(),
    searchQuality: rpcMock(),
    listCandidateSources: rpcMock(),
    listResearch: rpcMock(),
    listQuestions: rpcMock(),
    setCandidateShortlist: rpcMock(),
    findEmails: rpcMock(),
  },
};

vi.mock("../../shared/rpc", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../shared/rpc")>()),
  rpc: {
    bootstrap: shellApi.bootstrap,
    me: shellApi.me,
    notifications: {
      desktopActivity: vi.fn(async () => ({ ok: true })),
      claimBrowser: vi.fn(async () => ({ allowed: true, reserved: true })),
    },
    threads: {
      get: shellApi.get,
      messages: shellApi.messages,
      followUp: shellApi.followUp,
      send: shellApi.send,
      answer: shellApi.answer,
      stop: shellApi.stop,
      reportTiming: vi.fn(async () => ({ ok: true as const })),
      // An open, quiet stream: a rejected one makes the client resync on a real-time retry timer.
      subscribe: vi.fn(
        (_input: unknown, options?: { signal?: AbortSignal }) =>
          new Promise<never>((_resolve, reject) => {
            shellApi.dropStreams.add(reject);
            options?.signal?.addEventListener("abort", () => reject(options.signal?.reason));
          }),
      ),
      head: vi.fn().mockResolvedValue(null),
      markRead: vi.fn().mockResolvedValue({ ok: true }),
      prepare: vi.fn(async () => ({ ok: true })),
    },
    artifacts: { create: shellApi.createArtifact },
    routines: {
      list: shellApi.listRoutines,
      testRun: shellApi.testRun,
      update: shellApi.updateRoutine,
      history: vi.fn().mockResolvedValue({ runs: [], nextCursor: null }),
    },
    models: {
      credentials: vi.fn().mockResolvedValue([]),
      list: vi.fn().mockResolvedValue([]),
    },
    skills: { list: vi.fn().mockResolvedValue([]) },
    spaces: {
      list: shellApi.listSpaces,
      // The account stream stays open and quiet unless a test feeds it (shellApi.accountFeed).
      subscribe: vi.fn(async (_input: unknown, options?: { signal?: AbortSignal }) => ({
        async *[Symbol.asyncIterator]() {
          const queue: unknown[] = [];
          let wake = () => {};
          const feed = (frame: unknown) => {
            queue.push(frame);
            wake();
          };
          shellApi.accountFeed.add(feed);
          try {
            while (!options?.signal?.aborted) {
              if (!queue.length)
                await new Promise<void>((resolve) => {
                  wake = resolve;
                  options?.signal?.addEventListener("abort", () => resolve(), { once: true });
                });
              while (queue.length) yield queue.shift();
            }
          } finally {
            shellApi.accountFeed.delete(feed);
          }
        },
      })),
    },
    groups: {
      create: shellApi.createGroup,
      archive: shellApi.archiveGroup,
      restore: shellApi.restoreGroup,
      listArchived: shellApi.listArchivedGroups,
      // Tests hold few archived roles; one page returns the same list the test mutates.
      page: async () => {
        const items = await shellApi.listArchivedGroups();
        return { items, nextOffset: null, total: items.length };
      },
      get: vi.fn().mockRejectedValue(new Error("not found")),
    },
    bots: {
      listArchived: shellApi.listArchivedBots,
      archive: shellApi.archiveBot,
      update: shellApi.updateBot,
      reorder: shellApi.reorderBots,
    },
    memory: {
      list: vi.fn().mockResolvedValue([]),
    },
    agentSkills: { list: shellApi.listAgentSkills },
    voice: { status: vi.fn().mockResolvedValue(null) },
    messaging: { status: vi.fn().mockResolvedValue({ enabled: false, providers: [] }) },
    usage: {
      costs: vi.fn().mockResolvedValue({
        total: { credits: 0, calls: 0, tokens: 0 },
        month: { credits: 0, calls: 0, tokens: 0 },
        days: [],
        roles: [],
      }),
    },
    connections: { list: vi.fn().mockResolvedValue([]), catalog: vi.fn().mockResolvedValue([]) },
    recruiting: shellApi.recruiting,
  },
}));
