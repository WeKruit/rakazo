import "../../shared/query.test-support";
// @vitest-environment jsdom
import type { ReactNode } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  clearRecruitingReads,
  createRecruitingReadCache,
  revalidateRecruitingReads,
} from "../../shared/recruiting-read-cache";

const listCandidates = vi.hoisted(() => vi.fn());
const crmData = vi.hoisted(() => vi.fn());
const correspondence = vi.hoisted(() => vi.fn());
const roleCampaign = vi.hoisted(() => vi.fn());
const sequenceDraft = vi.hoisted(() => vi.fn());
vi.mock("../../shared/rpc", () => ({
  rpc: { recruiting: { listCandidates, crmData, correspondence, roleCampaign, sequenceDraft } },
}));
vi.mock("@lingui/react/macro", () => ({
  Trans: ({ children }: { children: ReactNode }) => children,
  Plural: ({ value, _1, other }: { value: number; _1: string; other: string }) =>
    (value === 1 ? _1 : other).replace("#", String(value)),
  useLingui: () => ({
    t: (parts: TemplateStringsArray, ...values: unknown[]) =>
      parts.reduce((text, part, index) => text + part + (values[index] ?? ""), ""),
  }),
}));

import { ContactsTab } from "./ContactsTab";
import { InterviewTab } from "./InterviewTab";
import { InboxTab, SequenceTab } from "./index";
import { useKeyedPages, useKeyedRead } from "./shared";

const LATENCY = 300;
const ORG = "00000000-0000-4000-8000-000000000001";
const ROLE = "00000000-0000-4000-8000-000000000002";
const target = {
  mcpServerId: "crm-source",
  serverRevision: 3,
  organizationId: ORG,
  crmRoleId: ROLE,
  crmClientId: "00000000-0000-4000-8000-000000000003",
  clientLabel: "Acme",
  roleLabel: "Staff Engineer",
};
const source = { serverId: "crm-source", serverRevision: 3, name: "CRM", organizationId: ORG };
const checkedAt = "2026-10-22T10:00:00Z";
const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const person = (n: number) => ({
  candidateId: uuid(1000 + n),
  name: `Person ${n}`,
  email: null,
  phone: null,
  linkedinUrl: null,
  location: null,
  title: null,
  stage: "Interview",
  contactStatus: "email_found",
  outreachStatus: "replied",
  roleSpecId: ROLE,
  legacyClientLabel: "Acme",
  legacyRoleLabel: "Staff Engineer",
});
const TOTAL = 120;
type Input = { operation: string; offset?: number; limit?: number };
function respond(input: Input) {
  const offset = input.offset ?? 0;
  const limit = input.limit ?? 20;
  const end = Math.min(offset + limit, TOTAL);
  const base = { source, checkedAt, offset, total: TOTAL };
  if (input.operation === "candidates")
    return {
      ...base,
      operation: "candidates",
      scope: "organization",
      selectedRole: null,
      items: Array.from({ length: end - offset }, (_, i) => person(offset + i)),
      nextOffset: end < TOTAL ? end : null,
    };
  if (input.operation === "roleCampaigns")
    return {
      ...base,
      operation: "roleCampaigns",
      scope: "stored_role_campaigns",
      crmRoleId: ROLE,
      items: [],
      nextOffset: null,
    };
  if (input.operation === "roleMail")
    return {
      ...base,
      operation: "roleMail",
      scope: "stored_role_correspondence",
      crmRoleId: ROLE,
      supported: true,
      items: [],
      nextOffset: null,
    };
  throw new Error(`unexpected ${input.operation}`);
}
const delayed = <T,>(value: () => T) =>
  new Promise<T>((resolve, reject) =>
    setTimeout(() => {
      try {
        resolve(value());
      } catch (error) {
        reject(error);
      }
    }, LATENCY),
  );

let cleanup: (() => Promise<void>) | undefined;
beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  listCandidates.mockImplementation(() =>
    delayed(() => ({ crmTarget: { bindingEffectId: "binding", target } })),
  );
  crmData.mockImplementation((input: Input) => delayed(() => respond(input)));
  roleCampaign.mockImplementation(() =>
    delayed(() => ({ status: "none", serverId: null, campaign: null, leads: [] })),
  );
  correspondence.mockImplementation(() =>
    delayed(() => ({
      roleId: "role-1",
      status: "ready",
      checkedAt,
      connectionChanged: false,
      connections: [],
      emails: [],
      events: [],
      contacts: [],
      partial: false,
    })),
  );
});
afterEach(async () => {
  await cleanup?.();
  cleanup = undefined;
  vi.useRealTimers();
  vi.resetAllMocks();
  vi.unstubAllGlobals();
});

const hasRows = (view: HTMLElement) => view.textContent?.includes("Person 0") ?? false;

/** Virtual ms until the first CRM row renders, with every RPC taking LATENCY ms. */
async function timeToFirstRows(node: ReactNode) {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  await act(async () => root.render(node));
  let elapsed = 0;
  while (!hasRows(container) && elapsed < LATENCY * 10) {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(LATENCY);
    });
    elapsed += LATENCY;
  }
  cleanup = async () => {
    await act(async () => root.unmount());
    container.remove();
  };
  return { elapsed, container };
}
const props = { roleId: "role-1", spaceId: "space-1", conversation: { groupId: "group-1" } };

const requested = () =>
  crmData.mock.calls.reduce((sum, [input]) => sum + ((input as Input).limit ?? 0), 0);
const report = (label: string, elapsed: number) =>
  console.info(
    `[latency] ${label}: ${elapsed}ms, listCandidates ${listCandidates.mock.calls.length}, crmData ${crmData.mock.calls.length}, rows requested ${requested()}`,
  );

const tabs = { ContactsTab, SequenceTab, InboxTab, InterviewTab };
for (const [name, Tab] of Object.entries(tabs)) {
  it(`${name}: a tab without the role binding still reads it first (one serial hop)`, async () => {
    const { elapsed } = await timeToFirstRows(<Tab {...props} />);
    report(`${name} without binding`, elapsed);
    expect(elapsed).toBe(2 * LATENCY);
    expect(listCandidates).toHaveBeenCalledTimes(1);
  });

  it(`${name}: the panel's known binding renders the first small page after one read`, async () => {
    const { elapsed } = await timeToFirstRows(<Tab {...props} crmTarget={target} />);
    report(`${name} with binding`, elapsed);
    expect(elapsed).toBe(LATENCY);
    expect(listCandidates).not.toHaveBeenCalled();
    // List pages are 25 rows; Sequence also totals statuses in 50-row reads.
    for (const [input] of crmData.mock.calls)
      if ((input as Input).operation !== "sequenceStats")
        expect([25, ...(name === "SequenceTab" ? [50] : [])]).toContain((input as Input).limit);
  });

  it(`${name}: a revisited tab renders cached rows at once and refreshes in the background`, async () => {
    const readCache = createRecruitingReadCache();
    const cached = { ...props, crmTarget: target, readCache, readCacheScope: "user:space:thread" };
    await timeToFirstRows(<Tab {...cached} />);
    // Contacts fills its first 50-row page from two 25-row reads; let the second land.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(LATENCY);
    });
    await cleanup?.();
    crmData.mockClear();
    const { elapsed, container } = await timeToFirstRows(<Tab {...cached} />);
    report(`${name} revisit`, elapsed);
    expect(elapsed).toBe(0);
    expect(container.querySelector('[role="status"]')).toBeNull();
    // The background refresh still runs.
    expect(crmData).toHaveBeenCalled();
  });
}

it("SequenceTab reads the role's emails beside its campaign, not after it", async () => {
  roleCampaign.mockImplementation(() =>
    delayed(() => ({ status: "none", serverId: "server-1", campaign: null, leads: [] })),
  );
  sequenceDraft.mockImplementation(() =>
    delayed(() => ({ roleId: "role-1", roleTitle: "Role", mailboxes: [], campaigns: [], campaign: null })),
  );
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  cleanup = async () => {
    await act(async () => root.unmount());
    container.remove();
  };
  await act(async () => root.render(<SequenceTab {...props} crmTarget={target} />));
  // Before any read has answered, the campaign and the role's emails are both asked for.
  expect(roleCampaign).toHaveBeenCalledTimes(1);
  expect(sequenceDraft).toHaveBeenCalledTimes(1);
  expect(sequenceDraft.mock.calls[0]![0]).toMatchObject({ command: { operation: "read", roleId: "role-1" } });
  await act(async () => {
    await vi.advanceTimersByTimeAsync(LATENCY);
  });
  expect(sequenceDraft).toHaveBeenCalledTimes(1);
});

it("discards a response issued before the read cache was cleared", async () => {
  const readCache = createRecruitingReadCache();
  const cached = { ...props, crmTarget: target, readCache, readCacheScope: "user:space:thread" };
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  await act(async () => root.render(<ContactsTab {...cached} />));
  clearRecruitingReads(readCache);
  await act(async () => {
    await vi.advanceTimersByTimeAsync(LATENCY);
  });
  expect(container.textContent).not.toContain("Person 0");
  expect(readCache.client.getQueryCache().getAll().length).toBe(0);
  cleanup = async () => {
    await act(async () => root.unmount());
    container.remove();
  };
});

it("discards a stale page when the role changes before it returns", async () => {
  const other = { ...target, crmRoleId: "00000000-0000-4000-8000-000000000009" };
  crmData.mockImplementation((input: Input & { crmRoleId: string }) =>
    delayed(() => ({
      ...respond(input),
      items: [{ ...person(0), name: input.crmRoleId === ROLE ? "Old role" : "New role" }],
      nextOffset: null,
    })),
  );
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  await act(async () => root.render(<ContactsTab {...props} crmTarget={target} />));
  await act(async () => root.render(<ContactsTab {...props} crmTarget={other} />));
  await act(async () => {
    await vi.advanceTimersByTimeAsync(LATENCY);
  });
  expect(container.textContent).toContain("New role");
  expect(container.textContent).not.toContain("Old role");
  cleanup = async () => {
    await act(async () => root.unmount());
    container.remove();
  };
});

it("prefers the API's cursor over the offset when one is returned", async () => {
  crmData.mockImplementation((input: Input & { cursor?: string }) =>
    delayed(() => {
      const offset = input.cursor ? Number(input.cursor.slice(1)) : 0;
      const page = respond({ ...input, offset });
      return {
        ...page,
        offset: 0,
        nextOffset: null,
        nextCursor: page.nextOffset === null ? null : `c${page.nextOffset}`,
      };
    }),
  );
  const { container } = await timeToFirstRows(<ContactsTab {...props} crmTarget={target} />);
  // The first 50-row page reads the API's second 25 rows through its cursor.
  await act(async () => {
    await vi.advanceTimersByTimeAsync(LATENCY);
  });
  expect(container.querySelectorAll("tbody tr")).toHaveLength(50);
  expect(crmData.mock.calls[1]![0]).toMatchObject({ cursor: "c25" });
  expect(crmData.mock.calls[1]![0]).not.toHaveProperty("offset");
});

it("pages through every CRM row, 50 to a page, reading the next server pages as needed", async () => {
  const { container } = await timeToFirstRows(<ContactsTab {...props} crmTarget={target} />);
  await act(async () => {
    await vi.advanceTimersByTimeAsync(LATENCY);
  });
  const next = () =>
    [...container.querySelectorAll("button")].find(
      (b) => b.getAttribute("aria-label") === "Next page",
    );
  const firstName = () => container.querySelector("tbody tr th")?.textContent ?? "";
  expect(container.querySelectorAll("tbody tr:has(th)")).toHaveLength(50);
  expect(firstName()).toContain("Person 0");
  for (let start = 50; start < TOTAL; start += 50) {
    await act(async () => next()!.click());
    for (let read = 0; read < 2; read += 1)
      await act(async () => {
        await vi.advanceTimersByTimeAsync(LATENCY);
      });
    expect(firstName()).toContain(`Person ${start}`);
    expect(container.querySelectorAll("tbody tr:has(th)").length).toBe(Math.min(50, TOTAL - start));
  }
  expect(crmData.mock.calls.map(([input]) => (input as Input).offset ?? 0)).toEqual([
    0, 25, 50, 75, 100,
  ]);
});

it("keeps a read in flight through live refreshes, shows it, then reads once more", async () => {
  // Rounds J/K 12-09: with the refresh signal in the read key, a search's once-a-second updates
  // aborted or piled up reads, so Results stayed loading or showed 13 of 46 saved people.
  const pending: Array<(rows: string) => void> = [];
  const load = vi.fn(
    () =>
      new Promise<string>((resolve) => {
        pending.push(resolve);
      }),
  );
  function Rows({ refresh }: { refresh: number }) {
    const read = useKeyedRead("rows", load, {}, refresh);
    return <p>{read.data ?? "loading"}</p>;
  }
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  await act(async () => root.render(<Rows refresh={0} />));
  for (const refresh of [1, 2, 3]) await act(async () => root.render(<Rows refresh={refresh} />));
  expect(load).toHaveBeenCalledTimes(1);
  await act(async () => pending[0]!("13 people"));
  expect(container.textContent).toBe("13 people");
  expect(load).toHaveBeenCalledTimes(2);
  await act(async () => pending[1]!("46 people"));
  expect(container.textContent).toBe("46 people");
  expect(load).toHaveBeenCalledTimes(2);
  cleanup = async () => {
    await act(async () => root.unmount());
    container.remove();
  };
});

it("keeps a shared-cache read in flight through the shell's live revalidation", async () => {
  // Audit 12-09: each once-a-second live tick cancelled every in-flight read in the scope, so a read
  // slower than a second never landed while a search ran.
  const readCache = createRecruitingReadCache();
  const slot = { cache: readCache, key: "user:space:thread:tab:rows" };
  const pending: Array<(rows: string) => void> = [];
  const load = vi.fn(
    () =>
      new Promise<string>((resolve) => {
        pending.push(resolve);
      }),
  );
  function Rows({ refresh }: { refresh: number }) {
    const read = useKeyedRead("rows", load, slot, refresh);
    return <p>{read.data ?? "loading"}</p>;
  }
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  await act(async () => root.render(<Rows refresh={0} />));
  for (const refresh of [1, 2, 3]) {
    revalidateRecruitingReads(readCache, "user:space:thread");
    await act(async () => root.render(<Rows refresh={refresh} />));
  }
  expect(load).toHaveBeenCalledTimes(1);
  await act(async () => pending[0]!("13 people"));
  expect(container.textContent).toBe("13 people");
  expect(load).toHaveBeenCalledTimes(2);
  await act(async () => pending[1]!("46 people"));
  expect(container.textContent).toBe("46 people");
  cleanup = async () => {
    await act(async () => root.unmount());
    container.remove();
  };
});

it("keeps appended pages through a live refresh and revalidates them in place", async () => {
  // Paged lists kept the refresh in their own key, so each live update dropped every page loaded
  // with Load more and the list started over at its first page.
  const load = vi.fn(async (cursor: number | undefined) => ({
    rows: [`row ${cursor ?? 0}`],
    next: cursor === undefined ? 1 : null,
  }));
  let more: (() => void) | undefined;
  function Rows({ refresh }: { refresh: number }) {
    const read = useKeyedPages("pages", load, (page) => page.next, {}, refresh);
    more = read.loadMore;
    return <p>{read.pages?.flatMap((page) => page.rows).join(", ") ?? "loading"}</p>;
  }
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  await act(async () => root.render(<Rows refresh={0} />));
  await act(async () => more!());
  expect(container.textContent).toBe("row 0, row 1");
  await act(async () => root.render(<Rows refresh={1} />));
  expect(container.textContent).toBe("row 0, row 1");
  expect(load.mock.calls.map(([cursor]) => cursor)).toEqual([undefined, 1, undefined, 1]);
  cleanup = async () => {
    await act(async () => root.unmount());
    container.remove();
  };
});
