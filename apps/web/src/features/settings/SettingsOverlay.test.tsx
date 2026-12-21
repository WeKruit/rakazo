// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";

vi.mock("@lingui/react/macro", () => ({
  useLingui: () => ({ t: (strings: TemplateStringsArray) => strings.join("") }),
}));
vi.mock("./KnowledgeSection", () => ({
  AgentSkills: () => <p>Personal skill editor</p>,
  SpaceMemorySection: () => <p>Signed-in account memory</p>,
}));
vi.mock("./AccountSettingsOverlay", () => ({
  GeneralSettingsPanels: () => <p>Account preferences</p>,
  ComputerSettingsPanel: () => null,
  UpdatesSettingsPanel: () => <p>Software updates</p>,
  UsageSettingsPanel: () => null,
}));
vi.mock("./VoiceSettingsOverlay", () => ({ VoiceSettingsOverlay: () => <p>Voice controls</p> }));
vi.mock("./BillingSettingsPanel", () => ({ BillingSettingsPanel: () => null }));
vi.mock("./InternalCostsSettingsPanel", () => ({ InternalCostsSettingsPanel: () => null }));
vi.mock("./ModelSettingsOverlay", () => ({ ModelSettingsOverlay: () => <p>Model controls</p> }));
vi.mock("../../shared/components/ErrorBoundary", () => ({ lazyPanel: () => () => <p>Model controls</p> }));

import { SettingsOverlay, type SettingsSection } from "./SettingsOverlay";

let root: ReturnType<typeof createRoot> | undefined;
afterEach(async () => {
  await act(async () => root?.unmount());
  document.body.replaceChildren();
});
async function mount(
  isDeploymentOwner: boolean,
  initialSection: SettingsSection = "general",
  onDraftConsentChange?: (allowed: boolean) => void,
) {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () =>
    root!.render(
      <SettingsOverlay
        name="Example user"
        onUsageOpen={() => {}}
        onClose={() => {}}
        isDeploymentOwner={isDeploymentOwner}
        initialSection={initialSection}
        onDraftConsentChange={onDraftConsentChange}
      />,
    ),
  );
  return document.querySelector('[data-testid="user-settings"]')!;
}
it.each(["models", "voice", "updates"] as const)(
  "hides %s and rejects its initial section for ordinary users",
  async (section) => {
    const view = await mount(false, section);
    expect(view.getAttribute("data-settings-section")).toBe("general");
    for (const hidden of ["models", "voice", "updates"])
      expect(view.querySelector(`[data-testid="settings-nav-${hidden}"]`)).toBeNull();
    expect(view.textContent).toContain("Account preferences");
    expect(view.querySelector('[data-testid="settings-nav-usage"]')).not.toBeNull();
  },
);
it("retains the three sections for the deployment owner", async () => {
  const view = await mount(true, "updates");
  for (const section of ["models", "voice", "updates"])
    expect(view.querySelector(`[data-testid="settings-nav-${section}"]`)).not.toBeNull();
  expect(view.getAttribute("data-settings-section")).toBe("updates");
  expect(view.textContent).toContain("Software updates");
});

it("opens the personal skill editor for an ordinary account", async () => {
  const view = await mount(false);
  const skills = view.querySelector<HTMLButtonElement>('[data-testid="settings-nav-skills"]');
  expect(skills).not.toBeNull();
  await act(async () => skills!.click());
  expect(view.getAttribute("data-settings-section")).toBe("skills");
  expect(view.textContent).toContain("Personal skill editor");
});

it("opens saved account memory from the recruiter's settings", async () => {
  await mount(false);
  const button = [...document.querySelectorAll("button")].find((item) => item.textContent === "Memory");
  expect(button).toBeDefined();
  await act(async () => button!.click());
  expect(document.body.textContent).toContain("Signed-in account memory");
});

const consent = vi.hoisted(() => ({status: vi.fn(), allow: vi.fn(), revoke: vi.fn()}));
vi.mock("../../shared/rpc", () => ({rpc: {aiConsent: consent}}));

it.each([true, false])("lets a recruiter control only the disclosed Tab recipient (owner %s)", async (owner) => {
  const status = (allowed: boolean) => ({
    version: "v1", scope: "space",
    recipients: [
      { key: "chat", use: "model", name: "OpenAI", detail: "Other model", allowed: false },
      { key: "tab", use: "model", purpose: "draft", name: "Anthropic", detail: "Claude · session context", allowed },
    ],
  });
  consent.status.mockResolvedValue(status(false));
  consent.allow.mockResolvedValue(status(true));
  consent.revoke.mockResolvedValue(status(false));
  const consentChanged = vi.fn();
  const view = await mount(owner, "general", consentChanged);
  const nav = view.querySelector<HTMLButtonElement>('[data-testid="settings-nav-ai-data"]');
  expect(nav?.textContent).toBe("AI data");
  await act(async () => nav!.click());
  expect(view.textContent).toContain("Tab suggestions");
  expect(view.textContent).toContain("Claude · session context");
  expect(view.textContent).not.toContain("Other model");
  const press = async (label: string) => {
    const button = [...view.querySelectorAll("button")].find(item => item.textContent === label);
    expect(button).toBeDefined();
    await act(async () => button!.click());
  };
  await press("Allow");
  expect(consent.allow).toHaveBeenLastCalledWith({scope: "space", version:"v1", keys:["tab"]});
  await press("Revoke");
  expect(consent.revoke).toHaveBeenLastCalledWith({key:"tab"});
  expect(view.textContent).toContain("Allow");
  await press("Allow");
  expect(consentChanged.mock.calls).toEqual([[true], [false], [true]]);
});
