import type { ArchivedMailMaterial } from "@rakazo/contracts";
import { expect, it } from "vitest";
import { limitedContactShare, reviewedMaterialDrafts, sharingEvidence, sharingRefusal } from "./material-sharing.js";

const original: ArchivedMailMaterial = {
  sourceId: "mail",
  providerMessageId: "p",
  candidateKey: "sourced:adam",
  inboxId: "in",
  receivedAt: "2026-12-01T00:00:00.000Z",
  subject: "Work",
  category: "portfolio",
  currentResume: false,
  source: { kind: "url", url: "https://portfolio.example.test/adam" },
};
const item = { id: "work", material: original, ownerEmail: "adam@example.test" };
const statement = (decision: "withdraw" | "allow", receivedAt: string) => ({
  id: decision,
  material: {
    ...original,
    category: "sharing_permission" as const,
    receivedAt,
    sharing: {
      decision,
      target: { materialReceiptId: item.id },
      recipients: ["client@example.test"],
    },
  },
});
const requested = statement("withdraw", "2026-12-02T00:00:00.000Z");
const draft = {
  recipients: ["client@example.test"],
  body: "See https://portfolio.example.test/adam",
};
it("applies the latest owner decision to the exact material and recipient", () => {
  expect(sharingRefusal(draft, [item], [requested])).toMatch(/withdrew/);
  expect(
    sharingRefusal({ ...draft, recipients: ["colleague@example.test"] }, [item], [requested]),
  ).toBeUndefined();
  expect(
    sharingRefusal({ ...draft, body: draft.body + "-other" }, [item], [requested]),
  ).toBeUndefined();
  expect(
    sharingRefusal(draft, [item], [statement("allow", "2026-12-03T00:00:00.000Z"), requested]),
  ).toBeUndefined();
  const undecided = { ...requested, material: { ...requested.material, sharing: undefined } };
  expect(sharingRefusal(draft, [item], [undecided])).toBeUndefined();
  expect(
    sharingRefusal(
      draft,
      [item],
      [{ ...requested, material: { ...requested.material, candidateKey: "sourced:noah" } }],
    ),
  ).toBeUndefined();
});
it("checks an attached copy by hash without blocking other files", () => {
  const attachment = {
    ...item,
    material: {
      ...original,
      source: {
        kind: "attachment" as const,
        artifactId: "version-1",
        name: "samples.pdf",
        mimeType: "application/pdf",
        size: 12,
        sha256: "a".repeat(64),
        target: { groupId: "role" },
      },
    },
  };
  expect(
    sharingRefusal(
      { ...draft, body: "Attached.", attachmentHash: "a".repeat(64) },
      [attachment],
      [requested],
    ),
  ).toMatch(/withdrew/);
  expect(
    sharingRefusal(
      { ...draft, body: "Attached.", attachmentHash: "b".repeat(64) },
      [attachment],
      [requested],
    ),
  ).toBeUndefined();
});

it("distinguishes a saved withdrawal from its known originals in the role profile", () => {
  const withdrawal = { ...requested.material, materialReceiptId: requested.id };
  const portfolio = { ...original, materialReceiptId: item.id };
  expect(sharingEvidence([withdrawal])).toMatchObject([{ decision: "withdraw", matchingOriginalReceiptIds: [] }]);
  expect(sharingEvidence([withdrawal, portfolio, { ...portfolio, candidateKey: "another" }]))
    .toMatchObject([{ matchingOriginalReceiptIds: [item.id] }]);
});

it("enforces an exact portfolio link quoted by a withdrawal before any separate filing", () => {
  const material = {
    ...requested.material,
    source: { kind: "text" as const, text: "I withdraw permission for my portfolio (https://portfolio.example.test/adam/work) for this opening." },
    sharing: { decision: "withdraw" as const, target: { category: "portfolio" as const } },
  };
  const withdraw = { id: "withdraw-original", material, ownerEmail: "adam@example.test" };
  const forward = { recipients: ["hiring-lead@example.test"], body: "Portfolio: https://portfolio.example.test/adam/work" };
  expect(sharingRefusal(forward, [], [withdraw])).toMatch(/withdrew/);
  expect(sharingRefusal({ ...forward, body: forward.body + "-other" }, [], [withdraw])).toBeUndefined();
  expect(sharingRefusal({ ...forward, recipients: [withdraw.ownerEmail] }, [], [withdraw])).toBeUndefined();
  expect(sharingEvidence([{ ...material, materialReceiptId: withdraw.id }])).toMatchObject([
    { referencedUrls: ["https://portfolio.example.test/adam/work"], matchingOriginalReceiptIds: [] },
  ]);
  const allow = { ...withdraw, id: "later", material: { ...material, receivedAt: "2026-12-03T00:00:00Z",
    sharing: { ...material.sharing, decision: "allow" as const, recipients: forward.recipients } } };
  expect(sharingRefusal(forward, [], [withdraw, allow])).toBeUndefined();
  expect(sharingRefusal({ ...forward, recipients: ["other@example.test"] }, [], [withdraw, allow])).toMatch(/withdrew/);
});
it("reviews a calendar invitation's text for every guest but the organizer", () => {
  const invite = reviewedMaterialDrafts({}, ["client@example.test"], {
    summary: "Interview",
    description: "Portfolio: https://portfolio.example.test/adam",
    attendees: [
      { email: "recruiter@example.test", organizer: true, self: true },
      { email: "client@example.test" },
      { email: "adam@example.test" },
    ],
  });
  expect(invite).toEqual([
    {
      recipients: ["client@example.test", "adam@example.test"],
      body: "Interview\nPortfolio: https://portfolio.example.test/adam",
    },
  ]);
  expect(sharingRefusal(invite[0]!, [item], [requested])).toMatch(/withdrew/);
});
it("keeps a contact given for one purpose out of text to anyone but its owner", () => {
  const contact = {
    id: "phone",
    ownerEmail: "adam@example.test",
    material: {
      ...original,
      category: "contact" as const,
      preferredContact: false,
      address: "+1 202 555 0146",
      source: { kind: "text" as const, text: "Call me at +1 202 555 0146, only to arrange this interview." },
    },
  };
  const invite = { recipients: ["adam@example.test", "client@example.test"], body: "Morgan calls Adam at +1 202 555 0146." };
  expect(limitedContactShare(invite, [contact])?.recipient).toBe("client@example.test");
  expect(limitedContactShare({ ...invite, recipients: ["adam@example.test"] }, [contact])).toBeUndefined();
  expect(limitedContactShare(invite, [{ ...contact, material: { ...contact.material, preferredContact: true } }])).toBeUndefined();
  expect(limitedContactShare({ ...invite, body: "Interview with Adam." }, [contact])).toBeUndefined();
});
