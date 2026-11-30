import type { ProductEvent } from "@rakazo/contracts";
import { describe, expect, it } from "vitest";
import {
  applyAccountFrame,
  applyBotStatus,
  applyGroupRunStatus,
  applyRoleFacts,
  botStatusFromRunEvent,
  groupIsWorking,
} from "./bot-run-status";

const event = (type: string, payload: Record<string, unknown> = {}) =>
  ({ type, payload }) as Pick<ProductEvent, "type" | "payload">;

describe("bot status from run events", () => {
  it("reads the sidebar status straight from the event", () => {
    expect(botStatusFromRunEvent(event("run.started", { trigger: "user" }))).toBe("running");
    expect(botStatusFromRunEvent(event("run.started", { trigger: "tickets" }))).toBeNull();
    expect(botStatusFromRunEvent(event("run.waiting_input"))).toBe("waiting_input");
    expect(botStatusFromRunEvent(event("computer.takeover.requested"))).toBe("waiting_takeover");
    expect(botStatusFromRunEvent(event("run.completed"))).toBe("idle");
    expect(botStatusFromRunEvent(event("thread.progress"))).toBeNull();
  });

  it("keeps the same list when nothing changes", () => {
    const bots = [{ id: "a", status: "idle" }];
    expect(applyBotStatus(bots, "a", "idle")).toBe(bots);
    expect(applyBotStatus(bots, "missing", "running")).toBe(bots);
    expect(applyBotStatus(bots, "a", "running")).toEqual([{ id: "a", status: "running" }]);
  });
});

describe("role status", () => {
  it("is working only from its own conversation's runs", () => {
    expect(groupIsWorking({ working: true })).toBe(true);
    expect(groupIsWorking({ working: false })).toBe(false);
    expect(groupIsWorking({})).toBe(false);
  });

  it("follows run events of that conversation and keeps the list otherwise", () => {
    const groups = [{ threadId: "t1", working: false }, { threadId: "t2" }];
    expect(applyGroupRunStatus(groups, "t1", "idle")).toBe(groups);
    expect(applyGroupRunStatus(groups, "other", "running")).toBe(groups);
    expect(applyGroupRunStatus(groups, "t1", "running")).toEqual([
      { threadId: "t1", working: true },
      { threadId: "t2" },
    ]);
    expect(applyGroupRunStatus(groups, "t2", "waiting_input")).toBe(groups);
  });
});

describe("account stream frames", () => {
  const at = "2026-11-30T00:00:00.000Z";
  const bot = {
    id: "b",
    status: "idle",
    name: "Kruit",
    unread: false,
    preview: "",
    runErrorId: null,
  };
  const group = { id: "g", name: "New role", unread: false, preview: "", working: false };
  const lists = { bots: [bot], groups: [group] };

  it("applies a bot's and a role's state, and keeps the lists when nothing changed", () => {
    const running = applyAccountFrame(lists, { botId: "b", status: "waiting", updatedAt: at });
    expect(running).toMatchObject({ known: true, bots: [{ status: "waiting_input" }] });
    expect(running.groups).toBe(lists.groups);
    const renamed = applyAccountFrame(lists, {
      groupId: "g",
      name: "Robotics lead",
      working: true,
      needsInput: false,
      updatedAt: at,
    });
    expect(renamed.groups).toEqual([
      { ...group, name: "Robotics lead", working: true, needsInput: false },
    ]);
    const same = applyAccountFrame(lists, {
      botId: "b",
      status: "idle",
      unread: false,
      updatedAt: at,
    });
    expect(same.bots).toBe(lists.bots);
  });

  it("carries a role's people shown and running search to its sidebar line", () => {
    const next = applyAccountFrame(lists, {
      groupId: "g",
      shown: 4,
      searching: true,
      updatedAt: at,
    });
    expect(next.groups).toEqual([{ ...group, shown: 4, searching: true }]);
  });

  it("takes only the role facts from a fresh read, and keeps the list when they match", () => {
    const groups = [
      { id: "g", name: "Engineer", shown: 2, searching: true },
      { id: "h", name: "Designer" },
    ];
    const same = [{ id: "g", name: "Renamed", shown: 2, searching: true }];
    expect(applyRoleFacts(groups, same)).toBe(groups);
    const fresh = [
      { id: "g", name: "Renamed", shown: 5, searching: false },
      { id: "new", name: "Other", shown: 1, searching: false },
    ];
    expect(applyRoleFacts(groups, fresh)).toEqual([
      { id: "g", name: "Engineer", shown: 5, searching: false },
      groups[1],
    ]);
  });

  it("says when a frame names a bot or role the lists do not have", () => {
    expect(applyAccountFrame(lists, { groupId: "new", updatedAt: at }).known).toBe(false);
    expect(applyAccountFrame(lists, { botId: "new", updatedAt: at }).known).toBe(false);
  });
});
