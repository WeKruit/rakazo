import type { PrismaClient } from "@rakazo/db";
import { describe, expect, it, vi } from "vitest";
import { followMeetingLink, planMeetingLink } from "./meeting-links.js";

import { zoomJoinUrl } from "./zoom-meetings.js";
import { ZOOM_MCP_ENDPOINT } from "@rakazo/core";

const source = { provider: "zoom" as const, sourceId: "zoom", sourceRevision: 1 };
const context = { spaceId: "space", userId: "user", botId: "bot", operationId: "run" } as never;
const link = "https://us02web.zoom.us/j/81234567890?pwd=abc";

function deps(zoom: { id: string; revision: number } | null, fail = false, answer: unknown = { content: [] }) {
  const calls: { tool: string; args: Record<string, unknown> }[] = [];
  const prisma = {
    mcpServer: { findFirst: vi.fn(async () => zoom) },
    botMcpServer: {
      findFirst: vi.fn(async () => ({ allowAllTools: true, server: { revision: 1, endpoint: ZOOM_MCP_ENDPOINT, secretId: "fixture" } })),
    },
  } as unknown as PrismaClient;
  const connector = {
    async *execute(call: { tool: string; args: Record<string, unknown> }) {
      calls.push(call);
      if (fail) yield { type: "error" as const, message: "Meeting does not exist: 81234567890." };
      else if (answer !== null) yield { type: "result" as const, data: answer };
    },
  };
  return { calls, deps: { prisma, connector } as never };
}

describe("followMeetingLink", () => {
  it("moves the Zoom meeting with an approved move and deletes it with a cancel", async () => {
    const moved = deps({ id: "zoom", revision: 1 });
    await expect(
      followMeetingLink(moved.deps, context, {
        source, toolName: "update_event",
        link,
        startTime: "2027-01-14T18:30:00-05:00",
        endTime: "2027-01-14T19:15:00-05:00",
      }),
    ).resolves.toMatchObject({ outcome: "moved", meetingTool: "Zoom" });
    expect(moved.calls[0]).toMatchObject({
      tool: "meeting_update",
      args: { meetingId: "81234567890", start_time: "2027-01-14T23:30:00Z", duration: 45 },
    });
    const cancelled = deps({ id: "zoom", revision: 1 });
    await expect(
      followMeetingLink(cancelled.deps, context, { source, toolName: "delete_event", link }),
    ).resolves.toMatchObject({ outcome: "deleted" });
    expect(cancelled.calls[0]).toMatchObject({ tool: "meeting_delete", args: { meetingId: "81234567890" } });
  });

  it("reports an absent reply or a nested Zoom error without leaking host credentials", async () => {
    const error = { error: { message: "Account cannot edit this meeting" },
      start_url: "https://zoom.us/j/81234567890?host=private", password: "private" };
    for (const answer of [null, { structuredContent: error }, { content: [{ type: "text", text: JSON.stringify(error) }] }]) {
      const result = await followMeetingLink(deps({ id: "zoom", revision: 1 }, false, answer).deps, context,
        { source, toolName: "delete_event", link });
      expect(result).toMatchObject({ outcome: "failed", providerAnswer: expect.stringContaining(
        answer ? "Account cannot edit this meeting" : "No response") });
      expect(JSON.stringify(result)).not.toContain("private");
    }
  });

  it("leaves Meet links, title-only edits and unconnected Zoom alone, and reports Zoom's answer", async () => {
    const none = deps({ id: "zoom", revision: 1 });
    await expect(
      followMeetingLink(none.deps, context, { source, toolName: "delete_event", link: "https://meet.google.com/abc-defg-hij" }),
    ).resolves.toBeUndefined();
    await expect(
      followMeetingLink(none.deps, context, { source, toolName: "update_event", link }),
    ).resolves.toBeUndefined();
    expect(none.calls).toEqual([]);
    await expect(
      followMeetingLink(deps(null).deps, context, { source, toolName: "delete_event", link }),
    ).resolves.toMatchObject({ outcome: "not_connected" });
    await expect(
      followMeetingLink(deps({ id: "zoom", revision: 1 }, true).deps, context, { source, toolName: "delete_event", link }),
    ).resolves.toMatchObject({ outcome: "failed", providerAnswer: expect.stringContaining("Meeting does not exist") });
  });
});

describe("zoomJoinUrl", () => {
  it("finds the guests' join link in any answer shape and never the host's start link", () => {
    expect(zoomJoinUrl({ start_url: "https://zoom.us/s/81234567890?zak=x", join_url: link })).toBe(link);
    expect(zoomJoinUrl({ content: [{ type: "text", text: `Created. Join: ${link}` }] })).toBe(link);
    expect(zoomJoinUrl({ start_url: "https://zoom.us/s/81234567890?zak=x" })).toBeUndefined();
  });
});


it("never uses a host credential as a guest link, including inside serialized Zoom answers", () => {
  const host = "https://zoom.us/j/81234567890?zak=private";
  expect(zoomJoinUrl({ content: [{ text: JSON.stringify({ start_url: host, join_url: link }) }] })).toBe(link);
  expect(zoomJoinUrl({ content: [{ text: JSON.stringify({ start_url: link }) }] })).toBeUndefined();
  expect(zoomJoinUrl({ join_url: host })).toBeUndefined();
});

it("binds the selected account, offers Meet when it is absent and leaves the saved choice intact", async () => {
  const source = { id: "zoom", revision: 3 };
  const db = {
    mcpServer: { findFirst: vi.fn().mockResolvedValueOnce(source).mockResolvedValue(null) },
    recruitingMeetingLinkChoice: { findUnique: vi.fn(async () => ({ provider: "zoom" })) },
  } as unknown as PrismaClient;
  expect(await planMeetingLink(db, context, undefined)).toEqual({
    externalMeeting: { provider: "zoom", sourceId: "zoom", sourceRevision: 3 },
  });
  expect(await planMeetingLink(db, context, undefined)).toEqual({
    addGoogleMeetUrl: true, meetingLinkFallback: { requested: "zoom", reason: "not_connected" },
  });
  expect(await planMeetingLink(db, context, "google_meet")).toEqual({ addGoogleMeetUrl: true });
});

it("does not adopt an echoed topic, a mismatched id or a second room from a Zoom answer", () => {
  expect(zoomJoinUrl({ topic: link, agenda: link })).toBeUndefined();
  expect(zoomJoinUrl({ structuredContent: { id: 91234567890, join_url: link } })).toBeUndefined();
  expect(zoomJoinUrl({ content: [{ type: "text", text: JSON.stringify({ id: 81234567890, join_url: link }) }] })).toBe(link);
  expect(zoomJoinUrl({ content: [{ type: "text", text: link + " https://zoom.us/j/92345678901" }] })).toBeUndefined();
});
