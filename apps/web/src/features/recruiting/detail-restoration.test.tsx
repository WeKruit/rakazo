// @vitest-environment jsdom
import type { ReactNode } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter, useLocation, useNavigate } from "react-router-dom";
import { afterEach, expect, it, vi } from "vitest";
import { ContactsTab } from "./ContactsTab";
import type { RecruitingDetailTarget } from "./detail";
import {
  pendingDetailTarget,
  RecruitingDetailProvider,
  useRecruitingDetailController,
} from "./detail";

const listCandidates = vi.hoisted(() => vi.fn());
const rows = vi.hoisted(() => ({ value: [] as unknown[] }));
vi.mock("./useRoleCandidates", () => ({
  useRoleCandidates: () => ({
    rows: rows.value,
    total: rows.value.length,
    crm: { status: "unbound" },
    crmRead: { failed: false, loading: false },
    more: { hasMore: false },
  }),
}));
vi.mock("./CandidateDirectory", () => ({ CandidateDirectory: () => null }));
vi.mock("../../shared/rpc", () => ({
  rpc: { recruiting: { listCandidates, correspondence: async () => ({ roleId: "role-1", contacts: [] }) } },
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
const key = "linkedin:synthetic.person";
const target: RecruitingDetailTarget = {
  view: "contact",
  person: { candidateId: key, name: "Synthetic person" },
  role: { roleId: "role-1", spaceId: "space-1", conversation: { groupId: "group-1" } },
};
let cleanup: (() => Promise<void>) | undefined;
afterEach(async () => {
  await cleanup?.();
  cleanup = undefined;
  vi.unstubAllGlobals();
});

it("restores only an exact candidate and known tab, including dotted candidate keys", () => {
  for (const view of ["contact", "thread", "interview", "activity", "tasks", "notes"]) {
    expect(pendingDetailTarget(target, `${view}.${key}`)).toEqual({ ...target, view });
  }
  for (const pending of [`notes.${key}.other`, `notes.other${key}`, `unknown.${key}`, `notes.`]) {
    expect(pendingDetailTarget(target, pending)).toBeUndefined();
  }
});

it("opens a saved note link using the source or CRM identity of the same role row", () => {
  const merged = {
    ...target,
    crm: true,
    person: { ...target.person, candidateId: "crm-pk", searchCandidateKey: key },
  };
  expect(pendingDetailTarget(merged,"contact.sourced:"+key)?.view).toBe("contact");
  expect(pendingDetailTarget(merged, "notes.sourced:" + key)?.view).toBe("notes");
  expect(pendingDetailTarget(merged, "notes.crm:crm-pk")?.view).toBe("notes");
  // An interview's candidate link opens their interview briefing by the saved search key.
  expect(pendingDetailTarget(merged, "interview.sourced:" + key)?.view).toBe("interview");
  expect(pendingDetailTarget(merged, "thread.crm:crm-pk")?.view).toBe("thread");
  expect(pendingDetailTarget(merged, "notes.sourced:another")).toBeUndefined();
  expect(pendingDetailTarget({ ...merged, crm: false }, "notes.crm:crm-pk")).toBeUndefined();
});

it("restores a reloaded Notes tab when Contacts loads its person without adding history", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  rows.value = [];
  let current: ReturnType<typeof useRecruitingDetailController>;
  let back: () => void = () => undefined;
  let location = "";
  function Workbench() {
    const detail = useRecruitingDetailController("group-1");
    current = detail;
    const navigate = useNavigate();
    back = () => navigate(-1);
    const route = useLocation();
    location = `${route.pathname}${route.search}`;
    return (
      <RecruitingDetailProvider value={detail}>
        <ContactsTab {...target.role!} />
      </RecruitingDetailProvider>
    );
  }
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  cleanup = async () => {
    await act(async () => root.unmount());
    host.remove();
  };
  const path = `/role?view=contacts&detail=${encodeURIComponent(`notes.sourced:${key}`)}&note=saved-note`;
  const render = () =>
    root.render(
      <MemoryRouter initialEntries={["/previous", path]} initialIndex={1}>
        <Workbench />
      </MemoryRouter>,
    );
  await act(async () => render());
  expect(current!.current).toBeUndefined();
  expect(current!.pending).toBe(`notes.sourced:${key}`);
  // The exact loaded search-result identity supplies the snapshot. No synthetic profile or
  // URL-only target is inserted while the list is still absent.
  rows.value = [{ key, name: "Synthetic person", sourced: { candidateKey: key }, crm: null }];
  await act(async () => render());
  expect(current!.current).toMatchObject({ view: "notes", person: { candidateId: key } });
  expect(current!.pending).toBeNull();
  expect(new URL(location, "https://app.example.test").searchParams.get("note")).toBe("saved-note");
  expect(current!.stack).toHaveLength(1);
  await act(async () => back());
  expect(location).toBe("/previous");
  expect(current!.current).toBeUndefined();
});

it("opens the published person's saved profile when the first Contacts page does not contain them", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT",true);
  rows.value = [];
  listCandidates.mockResolvedValue({items:[{candidateKey:key,roleId:"role-1",name:"Saved off-page person",title:"Designer",email:null,linkedinUrl:null}],nextCursor:null});
  let current: ReturnType<typeof useRecruitingDetailController>;
  function Workbench() {
    current=useRecruitingDetailController("group-1");
    return <RecruitingDetailProvider value={current}><ContactsTab {...target.role!}/></RecruitingDetailProvider>;
  }
  const root=createRoot(document.createElement("div"));
  cleanup=async()=>{await act(async()=>root.unmount());};
  await act(async()=>root.render(<MemoryRouter initialEntries={["/role?view=contacts&detail=contact.sourced:"+encodeURIComponent(key)]}><Workbench/></MemoryRouter>));
  await vi.waitFor(()=>expect(current!.current?.person.name).toBe("Saved off-page person"));
  expect(listCandidates).toHaveBeenCalledWith(expect.objectContaining({roleId:"role-1",query:key}),expect.anything());
});

async function renderRestored(entries: { pathname: string; search: string; state?: unknown }[]) {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  rows.value = [];
  const seen = {
    detail: undefined as ReturnType<typeof useRecruitingDetailController> | undefined,
    location: "",
  };
  function Workbench() {
    const detail = useRecruitingDetailController("group-1");
    seen.detail = detail;
    const route = useLocation();
    seen.location = `${route.pathname}${route.search}`;
    return (
      <RecruitingDetailProvider value={detail}>
        <ContactsTab {...target.role!} />
      </RecruitingDetailProvider>
    );
  }
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  cleanup = async () => {
    await act(async () => root.unmount());
    host.remove();
  };
  const render = () =>
    root.render(
      <MemoryRouter initialEntries={entries} initialIndex={entries.length - 1}>
        <Workbench />
      </MemoryRouter>,
    );
  await act(async () => render());
  rows.value = [{ key, name: "Synthetic person", sourced: { candidateKey: key }, crm: null }];
  await act(async () => render());
  return seen;
}

it("Close after a reload unwinds every panel entry, not just the restored one", async () => {
  const role = "/role";
  const seen = await renderRestored([
    { pathname: role, search: "?view=contacts" },
    {
      pathname: role,
      search: `?view=contacts&detail=${encodeURIComponent(`contact.sourced:${key}`)}`,
      state: { detailDepth: 1 },
    },
    {
      pathname: role,
      search: `?view=contacts&detail=${encodeURIComponent(`notes.sourced:${key}`)}`,
      state: { detailDepth: 2 },
    },
  ]);
  expect(seen.detail!.current).toMatchObject({ view: "notes" });
  await act(async () => seen.detail!.close());
  expect(seen.location).toBe("/role?view=contacts");
  expect(seen.detail!.current).toBeUndefined();
});

it("Close on a shared link closes the panel in place instead of leaving the page", async () => {
  const seen = await renderRestored([
    { pathname: "/previous", search: "" },
    {
      pathname: "/role",
      search: `?view=contacts&detail=${encodeURIComponent(`contact.sourced:${key}`)}`,
    },
  ]);
  expect(seen.detail!.current).toMatchObject({ view: "contact" });
  await act(async () => seen.detail!.close());
  expect(seen.location).toBe("/role?view=contacts");
  expect(seen.detail!.current).toBeUndefined();
});
