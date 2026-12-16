// @vitest-environment jsdom
import type { ReactNode } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { authClient } from "../lib/auth";
import type { AuthCapabilities } from "../lib/auth-capabilities";
import { fetchAuthCapabilities } from "../lib/auth-capabilities";
import { selectedSpaceId, selectSpace } from "../lib/rpc";
import { AuthPage } from "./Auth";
import WaitlistReview from "./WaitlistReview";

vi.mock("@lingui/react/macro", () => ({
  useLingui: () => ({
    t: (strings: TemplateStringsArray, ...values: unknown[]) =>
      strings.reduce((text, part, index) => text + part + (values[index] ?? ""), ""),
  }),
  Trans: ({ children }: { children: ReactNode }) => children,
}));
vi.mock("@rakazo/ui-web", () => ({
  Button: ({
    children,
    variant,
    size,
    ...props
  }: React.ComponentProps<"button"> & { variant?: string; size?: string }) => (
    <button data-variant={variant ?? "default"} data-size={size} {...props}>
      {children}
    </button>
  ),
  Input: (props: React.ComponentProps<"input">) => <input {...props} />,
  Label: ({ children, htmlFor, ...props }: React.ComponentProps<"label">) => (
    <label htmlFor={htmlFor} {...props}>
      {children}
    </label>
  ),
}));
vi.mock("../lib/auth-capabilities", () => ({ fetchAuthCapabilities: vi.fn() }));
vi.mock("../lib/auth", () => ({
  authClient: {
    signIn: { social: vi.fn(async () => ({})), email: vi.fn(async () => ({})) },
    signUp: { email: vi.fn(async () => ({})) },
    sendVerificationEmail: vi.fn(async () => ({})),
  },
}));
const capabilities: AuthCapabilities = {
  passwordAuth: false,
  sso: { name: "Example", availability: "unavailable" },
  passwordReset: false,
  resetUrl: null,
};
let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
beforeEach(() => {
  vi.clearAllMocks();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.restoreAllMocks();
  window.localStorage.clear();
  delete window.rakazoDesktop;
});
async function render(mode: "in" | "up" | "forgot" = "in") {
  await act(async () =>
    root.render(
      <MemoryRouter>
        <AuthPage mode={mode} />
      </MemoryRouter>,
    ),
  );
}
it("shows no credential form while capabilities load", async () => {
  vi.mocked(fetchAuthCapabilities).mockReturnValue(new Promise(() => undefined));
  await render();
  expect(host.querySelector("input")).toBeNull();
  expect(host.textContent).toContain("Loading…");
});
it.each(["in", "up"] as const)("offers SSO and hides credentials on %s", async (mode) => {
  vi.mocked(fetchAuthCapabilities).mockResolvedValue(capabilities);
  await render(mode);
  expect(host.querySelector("h1")?.textContent).toBe(
    mode === "in" ? "Sign in to WeKruit Headhunter" : "Create your WeKruit Headhunter account",
  );
  expect(host.querySelector("img")?.getAttribute("src")).toBe("/wekruit-logo.png");
  expect(host.textContent).toContain("Continue with Example");
  expect(host.querySelector("input")).toBeNull();
  const sso = host.querySelector("button")!;
  expect(sso.dataset.variant).toBe("default");
  expect(sso.className).toContain("w-full");
});
it("retries failed capabilities without exposing a password form", async () => {
  vi.mocked(fetchAuthCapabilities)
    .mockRejectedValueOnce(new Error())
    .mockResolvedValueOnce(capabilities);
  await render();
  expect(host.textContent).toContain("Could not load sign-in options");
  expect(host.querySelector("input")).toBeNull();
  const retry = [...host.querySelectorAll("button")].find(
    (button) => button.textContent === "Retry",
  )!;
  await act(async () => retry.click());
  expect(fetchAuthCapabilities).toHaveBeenCalledTimes(2);
  expect(host.textContent).toContain("Continue with Example");
});
it.each(["in"] as const)("puts quiet SSO below the primary action on %s", async (mode) => {
  vi.mocked(fetchAuthCapabilities).mockResolvedValue({ ...capabilities, passwordAuth: true });
  await render(mode);
  const email = host.querySelector('input[name="email"]')!;
  const password = host.querySelector('input[type="password"]')!;
  const submit = host.querySelector('button[type="submit"]')!;
  const sso = [...host.querySelectorAll("button")].find(
    (button) => button.textContent === "Continue with Example",
  )!;
  for (const [first, second] of [
    [email, password],
    [password, submit],
    [submit, sso],
  ] as const) {
    expect(first.compareDocumentPosition(second) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  }
  expect(submit.getAttribute("data-variant")).toBe("default");
  expect(sso.dataset.variant).toBe("link");
  expect(sso.dataset.size).toBe("sm");
});

it("keeps company SSO off sign-up and links the terms there", async () => {
  vi.mocked(fetchAuthCapabilities).mockResolvedValue({ ...capabilities, passwordAuth: true });
  await render("up");
  expect(host.textContent).not.toContain("Continue with Example");
  expect(host.querySelector('a[href="/terms"]')).not.toBeNull();
  expect(host.querySelector('a[href="/privacy"]')).not.toBeNull();
});

it("offers a domain-limited SSO only once an email at its domain is typed", async () => {
  vi.mocked(fetchAuthCapabilities).mockResolvedValue({
    ...capabilities,
    passwordAuth: true,
    sso: { name: "Example", availability: "available", domains: ["example.com"] },
  });
  await render("in");
  expect(host.textContent).not.toContain("Continue with Example");
  const email = host.querySelector<HTMLInputElement>('input[name="email"]')!;
  const type = async (value: string) =>
    act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(email, value);
      email.dispatchEvent(new Event("input", { bubbles: true }));
    });
  await type("someone@outside.test");
  expect(host.textContent).not.toContain("Continue with Example");
  await type("Someone@Example.com ");
  expect(host.textContent).toContain("Continue with Example");
});

it("confirms a verified email on the sign-in page", async () => {
  vi.mocked(fetchAuthCapabilities).mockResolvedValue({ ...capabilities, passwordAuth: true });
  await act(async () =>
    root.render(
      <MemoryRouter initialEntries={["/sign-in?verified=1"]}>
        <AuthPage mode="in" />
      </MemoryRouter>,
    ),
  );
  expect(host.querySelector('[role="status"]')?.textContent).toBe(
    "Email verified. Sign in to continue.",
  );
});

it.each([
  ["signs a registered email in", {}, 0],
  [
    "creates an account for a new email",
    { error: { code: "INVALID_EMAIL_OR_PASSWORD", message: "Invalid email or password" } },
    1,
  ],
] as const)("submits sign-up as one form: %s", async (_name, existing, signUps) => {
  vi.mocked(fetchAuthCapabilities).mockResolvedValue({ ...capabilities, passwordAuth: true });
  vi.mocked(authClient.signIn.email).mockResolvedValueOnce(existing as never);
  await render("up");
  const set = async (name: string, value: string) =>
    act(async () => {
      const input = host.querySelector<HTMLInputElement>(`input[name="${name}"]`)!;
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
  await set("email", "someone@example.test");
  await set("password", "offline-password12");
  await act(async () => host.querySelector("form")!.requestSubmit());
  expect(authClient.signIn.email).toHaveBeenCalledWith({
    email: "someone@example.test",
    password: "offline-password12",
  });
  expect(authClient.signUp.email).toHaveBeenCalledTimes(signUps);
});

it("hides SSO in password recovery", async () => {
  vi.mocked(fetchAuthCapabilities).mockResolvedValue({ ...capabilities, passwordAuth: true });
  await render("forgot");
  expect(host.textContent).not.toContain("Continue with Example");
});

it.each(["in", "up"] as const)(
  "clears the previous account's Space before starting SSO on %s",
  async (mode) => {
    expect(selectSpace("previous-account-space")).toBe(true);
    vi.mocked(fetchAuthCapabilities).mockResolvedValue(capabilities);
    let selectedAtSignIn: string | null | undefined;
    vi.mocked(authClient.signIn.social).mockImplementationOnce(async () => {
      selectedAtSignIn = selectedSpaceId();
      return {
        data: null,
        error: {
          code: "SSO_UNAVAILABLE",
          message: "Unavailable",
          status: 503,
          statusText: "Unavailable",
        },
      };
    });
    await render(mode);
    const button = host.querySelector("button")!;
    await act(async () => button.click());
    expect(authClient.signIn.social).toHaveBeenCalledTimes(1);
    expect(selectedAtSignIn).toBeNull();
    expect(selectedSpaceId()).toBeNull();
    expect(host.querySelector('[role="alert"]')?.textContent).toBe(
      "SSO is temporarily unavailable. Try again.",
    );
  },
);

it("selects a non-redirecting SSO request on desktop", async () => {
  vi.spyOn(window, "open").mockReturnValue({ close: vi.fn() } as unknown as Window);
  window.rakazoDesktop = {} as NonNullable<Window["rakazoDesktop"]>;
  vi.mocked(fetchAuthCapabilities).mockResolvedValue(capabilities);
  vi.mocked(authClient.signIn.social).mockResolvedValue({
    data: null,
    error: { message: "Unavailable", status: 503, statusText: "Unavailable" },
  });
  await render();
  const button = Array.from(host.querySelectorAll("button")).find((button) =>
    button.textContent?.includes("Continue with"),
  );
  expect(button).toBeDefined();
  await act(async () => button!.click());
  expect(authClient.signIn.social).toHaveBeenCalledWith(
    expect.objectContaining({ provider: "oidc", disableRedirect: true }),
  );
});

it("starts SSO once while the start is pending and allows a retry after it fails", async () => {
  vi.mocked(fetchAuthCapabilities).mockResolvedValue(capabilities);
  let fail: () => void = () => undefined;
  vi.mocked(authClient.signIn.social).mockReturnValueOnce(
    new Promise((resolve) => {
      fail = () => resolve({ data: null, error: { code: "state_mismatch" } } as never);
    }) as never,
  );
  await render();
  const button = Array.from(host.querySelectorAll("button")).find((button) =>
    button.textContent?.includes("Continue with"),
  )!;
  await act(async () => {
    button.click();
    button.click();
  });
  expect(button.disabled).toBe(true);
  expect(authClient.signIn.social).toHaveBeenCalledTimes(1);
  await act(async () => fail());
  expect(host.textContent).toContain("That sign-in attempt expired or was started twice.");
  expect(button.disabled).toBe(false);
  await act(async () => button.click());
  expect(authClient.signIn.social).toHaveBeenCalledTimes(2);
});

it("names the address on the check-email page and resends the link", async () => {
  vi.mocked(fetchAuthCapabilities).mockResolvedValue({ ...capabilities, passwordAuth: true });
  await act(async () =>
    root.render(
      <MemoryRouter
        initialEntries={[
          { pathname: "/sign-up", search: "?verify=email", state: { email: "new@example.test" } },
        ]}
      >
        <AuthPage mode="up" />
      </MemoryRouter>,
    ),
  );
  expect(host.textContent).toContain("We sent a link to new@example.test.");
  const resend = [...host.querySelectorAll("button")].find(
    (button) => button.textContent === "Resend email",
  )!;
  await act(async () => resend.click());
  expect(authClient.sendVerificationEmail).toHaveBeenCalledWith(
    expect.objectContaining({ email: "new@example.test" }),
  );
  expect(host.textContent).toContain("Sent");
});

it("requests access without a password, keeps fields on failure and routes approved users to signup", async () => {
  vi.mocked(fetchAuthCapabilities).mockResolvedValue({
    ...capabilities,
    passwordAuth: true,
    signupWaitlist: true,
  });
  const post = vi
    .spyOn(globalThis, "fetch")
    .mockResolvedValueOnce(new Response("", { status: 429 }))
    .mockResolvedValueOnce(new Response("", { status: 202 }));
  await render("up");
  expect(host.textContent).toContain("Join the waitlist");
  expect(host.querySelector('input[type="password"]')).toBeNull();
  const fields = { email: "qa@example.test", name: "Taylor", company: "Sample" };
  await act(async () => {
    for (const [key, value] of Object.entries(fields))
      host.querySelector<HTMLInputElement>(`input[name="${key}"]`)!.value = value;
    host.querySelector("form")!.requestSubmit();
  });
  expect(host.textContent).toContain("Too many requests");
  await act(async () => host.querySelector("form")!.requestSubmit());
  expect(JSON.parse(post.mock.calls.at(-1)![1]!.body as string)).toEqual(fields);
  expect(host.textContent).toContain("Request received");
  expect(authClient.signUp.email).not.toHaveBeenCalled();
  await act(async () =>
    host.querySelector<HTMLAnchorElement>('a[href="/sign-up?approved=1"]')!.click(),
  );
  expect(host.querySelector('input[type="password"]')).not.toBeNull();
});

it("requires a separate staff confirmation to approve and to notify", async () => {
  const id = "e4aacc10-f873-4b17-9300-eaa4d579115d";
  const item = {
    id,
    email: "qa@example.test",
    name: "Taylor",
    company: "Lab",
    createdAt: new Date().toISOString(),
    reviewedAt: null,
    notifiedAt: null,
  };
  const queue = (items: unknown[]) => Response.json({ items, next: null, canNotify: true });
  const fetcher = vi
    .spyOn(globalThis, "fetch")
    .mockResolvedValueOnce(queue([item]))
    .mockResolvedValueOnce(Response.json({ ok: true }))
    .mockResolvedValueOnce(queue([]))
    .mockResolvedValueOnce(queue([item]))
    .mockResolvedValueOnce(Response.json({ ok: true }))
    .mockResolvedValueOnce(queue([{ ...item, notifiedAt: new Date().toISOString() }]));
  await act(async () =>
    root.render(
      <MemoryRouter>
        <WaitlistReview />
      </MemoryRouter>,
    ),
  );
  const click = async (label: string) =>
    act(async () => {
      const button = Array.from(host.querySelectorAll("button")).find(
        (b) => b.textContent === label,
      );
      expect(button, label).toBeTruthy();
      button!.click();
    });
  expect(host.textContent).toContain(item.email);
  await click("Approve");
  expect(fetcher).toHaveBeenCalledTimes(1);
  await click("Confirm · Approve");
  expect(JSON.parse(fetcher.mock.calls[1]![1]!.body as string)).toEqual({ id, action: "approved" });
  await click("Approved");
  await click("Send approval email");
  expect(fetcher).toHaveBeenCalledTimes(4);
  await click("Confirm · Send approval email");
  expect(JSON.parse(fetcher.mock.calls[4]![1]!.body as string)).toEqual({ id, action: "notify" });
  expect(host.textContent).toContain("Approval email sent");
});
