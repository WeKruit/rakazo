// @vitest-environment jsdom

import type { RecruitingRoleCampaign } from "@rakazo/contracts";
import type { ReactNode } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { SendQueue } from "./SendQueue";

vi.mock("@lingui/react/macro", () => ({
  Trans: ({ children }: { children: ReactNode }) => children,
  useLingui: () => ({
    t: (parts: TemplateStringsArray, ...values: unknown[]) =>
      parts.reduce((text, part, index) => text + part + (values[index] ?? ""), ""),
  }),
}));

const lead = (name: string, contactedAt: string | null, status = 1) => ({
  candidateKey: null,
  email: `${name.toLowerCase()}@x.test`,
  status,
  interestStatus: null,
  name,
  contactedAt,
});
const read = (status: number, extra: Partial<RecruitingRoleCampaign> = {}) =>
  ({
    status: "ready",
    serverId: "s1",
    campaign: { id: "c1", name: "Role", eaccount: null, status, stopOnReply: true },
    leads: [
      lead("Nicholas", null),
      lead("Weijie", null),
      lead("Ada", "2026-11-12T15:00:00.000Z"),
      lead("Bo", null, -1),
    ],
    ...extra,
  }) as RecruitingRoleCampaign;

const preview = {
  revision: "a".repeat(64),
  emails: [
    {
      name: "Nicholas",
      email: "nicholas@x.test",
      subject: "A role for Nicholas",
      body: "Nicholas, your first email.",
    },
    {
      name: "Weijie",
      email: "weijie@x.test",
      subject: "Meet our team",
      body: "Weijie, a different invitation.",
    },
  ],
};
it("shows who waits for their first email, when it goes out, and offers to send now", () => {
  const html = renderToStaticMarkup(
    <SendQueue
      campaign={read(1, { queuedFirstEmail: "Fri 09:00 America/Chicago" })}
      onAskChat={() => {}}
      onPreview={async () => preview}
      onSendNow={async () => {}}
    />,
  );
  expect(html).toContain("2 waiting for their first email · goes out Fri 09:00 America/Chicago");
  expect(html).toContain("Not emailed yet: Nicholas, Weijie · Emailed: Ada · 1 bounced");
  expect(html).toContain("Send now");
});

it("says a paused campaign holds people back and offers to resume", () => {
  const html = renderToStaticMarkup(<SendQueue campaign={read(2)} onAskChat={() => {}} />);
  expect(html).toContain("Sending is paused · 2 not emailed yet");
  expect(html).toContain("Resume sending");
});

it("offers to send now while people wait behind the gap between emails", () => {
  const html = renderToStaticMarkup(
    <SendQueue
      campaign={read(1, { queuedFirstEmail: "now" })}
      onAskChat={() => {}}
      onPreview={async () => preview}
      onSendNow={async () => {}}
    />,
  );
  expect(html).toContain("2 waiting for their first email<");
  expect(html).toContain("Send now");
});

it("stays out of the way when nothing waits or contact times are unknown", () => {
  const done = read(1);
  done.leads = done.leads.filter((entry) => entry.contactedAt);
  expect(renderToStaticMarkup(<SendQueue campaign={done} />)).toBe("");
  const unknown = read(1);
  unknown.leads = unknown.leads.map(({ contactedAt: _, ...rest }) => rest);
  expect(renderToStaticMarkup(<SendQueue campaign={unknown} />)).toBe("");
});

// E12: pausing is an internal action, one press with no card; resuming still asks in the chat.
it("offers to pause a sending campaign in one press, and not a paused one", () => {
  const sending = renderToStaticMarkup(
    <SendQueue campaign={read(1)} onAskChat={() => {}} onPause={async () => {}} />,
  );
  expect(sending).toContain("Pause sending");
  const paused = renderToStaticMarkup(
    <SendQueue campaign={read(2)} onAskChat={() => {}} onPause={async () => {}} />,
  );
  expect(paused).not.toContain("Pause sending");
  expect(paused).toContain("Resume sending");
});

// E13: Send now wrote a chat message for the recruiter and brought a second card in the chat. It
// now opens one dialog listing who gets which email now; its press is the one confirmation.
it("confirms Send now on one dialog listing who gets which email, then sends them", async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const onSendNow = vi.fn(async () => {});
  const onAskChat = vi.fn();
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  await act(async () => {
    root.render(
      <SendQueue
        campaign={read(1, { queuedFirstEmail: "Fri 09:00 America/Chicago" })}
        onPreview={async () => preview}
        onAskChat={onAskChat}
        onSendNow={onSendNow}
      />,
    );
  });
  const button = (label: string) =>
    [...document.querySelectorAll("button")].filter((item) => item.textContent === label);
  await act(async () => button("Send now")[0]!.click());
  const dialog = document.querySelector('[role="alertdialog"]');
  expect(dialog?.textContent).toContain("Send these emails now?");
  const messages = [...(dialog?.querySelectorAll("article") ?? [])].map((row) => row.textContent);
  expect(messages).toEqual(preview.emails.map((row) => expect.stringContaining(row.body)));
  for (const [index, row] of preview.emails.entries()) {
    expect(messages[index]).toContain(row.email);
    expect(messages[index]).toContain(row.subject);
  }
  expect(onSendNow).not.toHaveBeenCalled();
  await act(async () => button("Send now").at(-1)!.click());
  expect(onSendNow).toHaveBeenCalledOnce();
  expect(onSendNow).toHaveBeenCalledWith(preview, expect.any(String));
  expect(onAskChat).not.toHaveBeenCalled();
  await act(async () => root.unmount());
  host.remove();
});

it("offers Send now only on a full list of the people waiting", () => {
  const html = renderToStaticMarkup(
    <SendQueue
      campaign={read(1, { nextLeadCursor: "more" })}
      onAskChat={() => {}}
      onPreview={async () => preview}
      onSendNow={async () => {}}
    />,
  );
  expect(html).not.toContain("Send now");
});
