import "../../lib/query.test-support";
// @vitest-environment jsdom
import type { RecruitingContact } from "@rakazo/contracts";
import type { ComponentProps, ReactNode } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter, useLocation } from "react-router-dom";
import { expect, it, vi } from "vitest";

const list = vi.hoisted(() => vi.fn());
const facets = vi.hoisted(() => vi.fn(async (_input: object, _options: { signal: AbortSignal }) => ({ roles: [], statuses: [], tags: [] })));
vi.mock("../../lib/rpc", () => ({
  rpc: {
    recruiting: { contacts: { list, facets } },
  },
}));
vi.mock("@lingui/react/macro", () => ({
  Trans: ({ children }: { children: ReactNode }) => children,
  useLingui: () => ({
    t: (parts: TemplateStringsArray, ...values: unknown[]) =>
      parts.reduce((text, part, index) => text + part + (values[index] ?? ""), ""),
  }),
}));

import { AllContacts } from "./AllContacts";

it("reveals secondary fields without refetching contacts and retains them when paging on the server", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const person: RecruitingContact = {
    personKey: "example",
    noteKey: "example",
    name: "Example Person",
    title: "Platform Engineer",
    company: null,
    location: "Example City",
    school: "Example University",
    savedProfile: null,
    profileImageUrl: null,
    companyLogoUrl: null,
    companyWebsiteUrl: null,
    schoolLogoUrl: null,
    schoolWebsiteUrl: null,
    linkedinUrl: null,
    email: null,
    status: "saved",
    roles: [],
    tags: [],
    addedAt: null,
    lastContactedAt: null,
    lastRepliedAt: null,
  };
  list.mockResolvedValue({ items: [person], total: 51, nextCursor: "50" });
  const view = document.createElement("div");
  document.body.append(view);
  const root = createRoot(view);
  const settle = async () => {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
  };
  try {
    await act(async () =>
      root.render(
        <MemoryRouter>
          <AllContacts accountKey="test" spaceId="space-test" groups={[]} refreshSignal={0} />
        </MemoryRouter>,
      ),
    );
    await settle();
    const headers = () => [...view.querySelectorAll("thead th")].map((item) => item.textContent);
    expect(headers()).toEqual([
      "",
      "Name",
      "Contact",
      "Profiles",
      "Roles",
      "Current role",
      "Company",
      "Industry",
      "Skills",
      "Status",
      "Last contacted",
    ]);
    const display = [...view.querySelectorAll("button")].find(
      (item) => item.textContent === "Display columns",
    )!;
    await act(async () => display.click());
    const location = [...document.querySelectorAll<HTMLElement>('[role="menuitemcheckbox"]')].find(
      (item) => item.textContent === "Location",
    )!;
    expect(location).toBeDefined();
    await act(async () => location.click());
    expect(headers()).toContain("Location");
    expect(view.querySelector("tbody")?.textContent).toContain("Example City");
    expect(list).toHaveBeenCalledTimes(1);
    // Close the menu before following the normal page control.
    await act(async () => display.click());
    await act(async () =>
      view.querySelector<HTMLButtonElement>('[aria-label="Next page"]')!.click(),
    );
    await settle();
    expect(list).toHaveBeenLastCalledWith({ filters: {}, limit: 50, cursor: "50" }, {
      signal: expect.any(AbortSignal), context: { spaceId: "space-test" },
    });
    expect(headers()).toContain("Location");
  } finally {
    await act(async () => root.unmount());
    view.remove();
    vi.unstubAllGlobals();
  }
});

it("leads an empty new account to Kruit instead of a bare empty list", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  list.mockResolvedValue({ items: [], total: 0, nextCursor: null });
  const view = document.createElement("div");
  document.body.append(view);
  const root = createRoot(view);
  let path = "";
  function Where() {
    const location = useLocation();
    path = `${location.pathname}${location.search}`;
    return null;
  }
  try {
    await act(async () =>
      root.render(
        <MemoryRouter>
          <Where />
          <AllContacts
            accountKey="test" spaceId="space-test"
            groups={[
              { id: "recruiting-global-abc" } as ComponentProps<
                typeof AllContacts
              >["groups"][number],
            ]}
            refreshSignal={0}
          />
        </MemoryRouter>,
      ),
    );
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(view.textContent).toContain("No candidates yet");
    expect(view.textContent).not.toContain("No contacts match.");
    const find = [...view.querySelectorAll("button")].find(
      (button) => button.textContent === "Find candidates with Kruit",
    );
    await act(async () => find!.click());
    expect(path).toBe("/app/g/recruiting-global-abc?view=conversation");
  } finally {
    await act(async () => root.unmount());
    view.remove();
  }
});

it("waits for the verified workspace and aborts its unfinished reads when leaving", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  list.mockClear().mockImplementation(() => new Promise(() => {}));
  facets.mockClear().mockImplementationOnce(() => new Promise(() => {}));
  const view = document.createElement("div");
  const root = createRoot(view);
  const render = (spaceId?: string) => act(async () => root.render(
    <MemoryRouter>
      <AllContacts accountKey={JSON.stringify(["user", spaceId])} spaceId={spaceId} groups={[]} refreshSignal={0} />
    </MemoryRouter>,
  ));
  try {
    await render();
    expect(list).not.toHaveBeenCalled();
    expect(facets).not.toHaveBeenCalled();
    await render("first");
    const options = { context: { spaceId: "first" }, signal: expect.any(AbortSignal) };
    expect(list).toHaveBeenCalledExactlyOnceWith({ filters: {}, limit: 50 }, options);
    expect(facets).not.toHaveBeenCalled();
    const filter = [...view.querySelectorAll("button")].find((button) => button.textContent === "Filter")!;
    await act(async () => filter.click());
    expect(facets).toHaveBeenCalledExactlyOnceWith({}, options);
    const firstListSignal = list.mock.calls[0]![1].signal;
    const firstFacetSignal = facets.mock.calls[0]![1].signal;
    await render("second");
    expect(firstListSignal.aborted).toBe(true);
    expect(firstFacetSignal.aborted).toBe(true);
    expect(list).toHaveBeenCalledTimes(2);
    expect(facets).toHaveBeenCalledTimes(1);
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  }
});
