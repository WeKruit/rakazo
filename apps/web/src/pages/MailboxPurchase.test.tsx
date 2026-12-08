// @vitest-environment jsdom

import type { MailboxPurchaseStatus } from "@rakazo/contracts";
import type { ReactNode } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

vi.mock("@lingui/react/macro", () => ({
  useLingui: () => ({
    t: (strings: TemplateStringsArray) => strings.join(""),
    i18n: { locale: "en", date: () => "" },
  }),
  Trans: ({ children }: { children: ReactNode }) => children,
}));

const toast = vi.hoisted(() => ({ success: vi.fn() }));
vi.mock("@rakazo/ui-web", () => {
  const Pass = ({ children }: { children?: ReactNode }) => <>{children}</>;
  return {
    AlertDialog: ({ open, children }: { open: boolean; children?: ReactNode }) =>
      open ? <div role="alertdialog">{children}</div> : null,
    AlertDialogAction: ({ children, ...props }: React.ComponentProps<"button">) => (
      <button type="button" {...props}>
        {children}
      </button>
    ),
    AlertDialogCancel: Pass,
    AlertDialogContent: Pass,
    AlertDialogDescription: Pass,
    AlertDialogFooter: Pass,
    AlertDialogHeader: Pass,
    AlertDialogTitle: Pass,
    Button: ({ children, ...props }: React.ComponentProps<"button">) => (
      <button type="button" {...props}>
        {children}
      </button>
    ),
    Skeleton: () => <div data-testid="skeleton" />,
    Spinner: () => null,
    toast,
  };
});

const rpc = vi.hoisted(() => ({
  billing: { mailboxes: vi.fn(), buyMailboxes: vi.fn(), manageMailboxes: vi.fn() },
}));
vi.mock("../lib/rpc", () => ({ rpc }));
const purchase = vi.hoisted(() => ({ open: true }));
vi.mock("../lib/billing", async (original) => ({
  ...(await original<typeof import("../lib/billing")>()),
  get MAILBOX_PURCHASE_OPEN() {
    return purchase.open;
  },
}));

import { MailboxPurchase } from "./MailboxPurchase";

function status(overrides: Partial<MailboxPurchaseStatus> = {}): MailboxPurchaseStatus {
  return {
    enabled: true,
    price: { amount: 3000, currency: "usd", interval: "month" },
    setupPrice: { amount: 5000, currency: "usd" },
    mailboxesPerPack: 5,
    packs: 0,
    quantity: 0,
    state: "none",
    currentPeriodEndsAt: null,
    cancelAtPeriodEnd: false,
    hasCustomer: false,
    ...overrides,
  } as MailboxPurchaseStatus;
}

let container: HTMLDivElement;
const assign = vi.fn();

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("location", { ...window.location, assign, href: "http://app.test/app" });
  container = document.createElement("div");
  document.body.append(container);
});

afterEach(() => {
  container.remove();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

async function render(onChanged = vi.fn()) {
  const root = createRoot(container);
  await act(async () => root.render(<MailboxPurchase onChanged={onChanged} />));
  return { root, onChanged };
}

function button(name: string) {
  const found = [...container.querySelectorAll("button")].find(
    (b) => (b.getAttribute("aria-label") ?? b.textContent) === name,
  );
  if (!found) throw new Error(`no button ${name}`);
  return found;
}

it("sends a first purchase to payment for the chosen number of packs", async () => {
  rpc.billing.mailboxes.mockResolvedValue(status());
  rpc.billing.buyMailboxes.mockResolvedValue({ url: "https://pay.test/s", packs: 2 });
  await render();
  await act(async () => button("More").click());
  expect(container.textContent).toContain("10 addresses");
  await act(async () => button("Continue to payment").click());
  expect(rpc.billing.buyMailboxes).toHaveBeenCalledWith({ packs: 2 });
  expect(assign).toHaveBeenCalledWith("https://pay.test/s");
});

it("adds packs to a paid account only after confirming, then refreshes the plan", async () => {
  rpc.billing.mailboxes.mockResolvedValue(
    status({ packs: 2, quantity: 10, state: "active", hasCustomer: true }),
  );
  rpc.billing.buyMailboxes.mockResolvedValue({ url: null, packs: 3 });
  const { onChanged } = await render();
  // It starts one above the paid packs and never goes below that here.
  expect((button("Fewer") as HTMLButtonElement).disabled).toBe(true);
  await act(async () => button("Add").click());
  expect(rpc.billing.buyMailboxes).not.toHaveBeenCalled();
  await act(async () => button("Confirm").click());
  expect(rpc.billing.buyMailboxes).toHaveBeenCalledWith({ packs: 3 });
  expect(toast.success).toHaveBeenCalled();
  expect(onChanged).toHaveBeenCalled();
});

it("says the payment went through when coming back from it, once", async () => {
  vi.unstubAllGlobals();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  window.history.replaceState(null, "", "/app?settings=usage&purchase=mailboxes");
  rpc.billing.mailboxes.mockResolvedValue(status({ packs: 1, quantity: 5, state: "active" }));
  const { onChanged } = await render();
  expect(toast.success).toHaveBeenCalledTimes(1);
  expect(onChanged).toHaveBeenCalledTimes(1);
  expect(window.location.search).toBe("?settings=usage");
});

it("shows the offer with every control disabled while buying is not open", async () => {
  purchase.open = false;
  rpc.billing.mailboxes.mockResolvedValue(status({ enabled: false, price: null }));
  await render();
  expect(container.textContent).toContain("5 addresses on a new domain.");
  for (const name of ["Fewer", "More", "Coming soon"]) {
    expect((button(name) as HTMLButtonElement).disabled).toBe(true);
  }
  purchase.open = true;
});

it("shows nothing where mailboxes are not sold", async () => {
  rpc.billing.mailboxes.mockResolvedValue(status({ enabled: false, price: null }));
  await render();
  expect(container.textContent).toBe("");
});
