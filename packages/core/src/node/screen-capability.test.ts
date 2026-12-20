import { beforeEach, describe, expect, it } from "vitest";
import type { ScreenCapabilityScope } from "./screen-capability.js";
import {
  issueScreenCapability,
  openScreenCapability,
  REMOTE_SCREEN_CAPABILITY_MIN_REMAINING_MS,
  resetRemoteScreenCapabilityReuse,
  SCREEN_PROXY_TTL_MS,
} from "./screen-capability.js";

const scope: ScreenCapabilityScope = {
  botId: "bot",
  computerId: "computer",
  botGeneration: 2,
  computerGeneration: 3,
  controlLeaseId: null,
};
describe("remote screen capability reuse", () => {
  const upstream =
    "https://6100-sandbox.example/vnc.html?autoconnect=true&resize=scale&path=websockify%3Ftoken%3Dview-1&view_only=true";
  const issued = (now: number, nextScope = scope, url = upstream, secret = "fake-secret") =>
    issueScreenCapability(url, secret, "https://app.example", nextScope, now);

  beforeEach(() => {
    resetRemoteScreenCapabilityReuse();
  });

  it("reuses one remote seal across polls that a slow handshake can still be using", () => {
    const now = 1_000_000;
    const first = issued(now);
    const duringHandshake = issued(now + 5_000);
    expect(duringHandshake).toBe(first);
    const opened = openScreenCapability(new URL(first).pathname, "fake-secret", now + 5_000);
    expect(opened?.target.path).toBe(
      "/vnc.html?autoconnect=true&resize=scale&path=websockify%3Ftoken%3Dview-1&view_only=true",
    );
    expect(
      openScreenCapability(
        new URL(first).pathname.replace("/vnc.html", "/websockify"),
        "fake-secret",
        now + 5_000,
      )?.target.path,
    ).toBe("/websockify?token=view-1");
    expect(
      openScreenCapability(new URL(first).pathname, "fake-secret", now + SCREEN_PROXY_TTL_MS),
    ).toBeNull();
  });

  it("keeps the original expiry when a later client reads the cached seal", () => {
    const now = 1_000_000;
    const first = issued(now);
    const later = issued(now + 20 * 60_000);
    expect(later).toBe(first);
    const expiresAt = Number(new URL(later).pathname.match(/\/(\d+)\./)?.[1]);
    expect(expiresAt).toBe(now + SCREEN_PROXY_TTL_MS);
  });

  it("mints again once the held seal is inside the refresh window, without extending the old one", () => {
    const now = 1_000_000;
    const first = issued(now);
    const stillHeld = now + SCREEN_PROXY_TTL_MS - REMOTE_SCREEN_CAPABILITY_MIN_REMAINING_MS - 1;
    expect(issued(stillHeld)).toBe(first);
    const refreshAt = now + SCREEN_PROXY_TTL_MS - REMOTE_SCREEN_CAPABILITY_MIN_REMAINING_MS;
    const renewed = issued(refreshAt);
    expect(renewed).not.toBe(first);
    expect(openScreenCapability(new URL(first).pathname, "fake-secret", refreshAt)).not.toBeNull();
    expect(
      openScreenCapability(new URL(first).pathname, "fake-secret", now + SCREEN_PROXY_TTL_MS),
    ).toBeNull();
    expect(
      openScreenCapability(new URL(renewed).pathname, "fake-secret", refreshAt),
    ).not.toBeNull();
    expect(
      openScreenCapability(
        new URL(renewed).pathname,
        "fake-secret",
        refreshAt + SCREEN_PROXY_TTL_MS,
      ),
    ).toBeNull();
  });

  it("rotates when the upstream token, scope, secret, or origin changes", () => {
    const now = 1_000_000;
    const first = issued(now);
    expect(issued(now + 1, scope, upstream.replace("view-1", "view-2"))).not.toBe(first);
    expect(
      issued(now + 1, { ...scope, computerGeneration: scope.computerGeneration + 1 }),
    ).not.toBe(first);
    expect(issued(now + 1, { ...scope, controlLeaseId: "lease" })).not.toBe(first);
    expect(issued(now + 1, scope, upstream, "other-secret")).not.toBe(first);
    expect(
      issueScreenCapability(upstream, "fake-secret", "https://other.example", scope, now + 1),
    ).not.toBe(first);
  });

  it("keeps minting a fresh capability for loopback screens", () => {
    const local = "http://127.0.0.1:49152/embed.html?path=websockify%3Ftoken%3Dview-1";
    expect(issued(1_000_000, scope, local)).not.toBe(issued(1_000_001, scope, local));
  });
});
