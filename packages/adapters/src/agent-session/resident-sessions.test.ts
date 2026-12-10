import { expect, it, vi } from "vitest";
import { admitResidentSession, makeRoomForSessions, residentSessionLimit } from "./resident-sessions.js";

const GIB = 1024 ** 3;

it("sizes open sessions from the host's memory", () => {
  expect(residentSessionLimit(4 * GIB)).toBe(3);
  expect(residentSessionLimit(8 * GIB)).toBe(10);
  expect(residentSessionLimit(1 * GIB)).toBe(2);
});

it("closes the longest-idle sessions first and never a busy or the newly admitted one", () => {
  const session = (lastActivity: number, idle = true) => ({
    idle: () => idle,
    lastActivity: () => lastActivity,
    close: vi.fn(),
  });
  const oldest = session(1);
  const busy = session(0, false);
  const recent = session(5);
  const releases = [
    admitResidentSession("oldest", oldest, 10),
    admitResidentSession("busy", busy, 10),
    admitResidentSession("recent", recent, 10),
  ];
  const fresh = session(10);
  releases.push(admitResidentSession("fresh", fresh, 2));
  expect(oldest.close).toHaveBeenCalledOnce();
  expect(recent.close).toHaveBeenCalledOnce();
  expect(busy.close).not.toHaveBeenCalled();
  expect(fresh.close).not.toHaveBeenCalled();
  // The busy turn ends: nothing more to close while the open ones fit.
  makeRoomForSessions(2);
  expect(busy.close).not.toHaveBeenCalled();
  for (const release of releases) release();
});
