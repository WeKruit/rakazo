import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { sessionOwner, stageModelGateway, verifyStageLease } from "./stage-model-gateway.js";

it("routes only the enrolled stage identity to loopback and fails closed on a corrupt enrollment", async () => {
  const dir = await mkdtemp(join(tmpdir(), "actor-gateway-"));
  try {
    const stage = { MODAL_ENVIRONMENT: "test", DATA_DIR: dir };
    const root = join(dir, "stage-model-acceptance", "actors");
    await mkdir(root, { recursive: true });
    const marker = join(root, createHash("sha256").update("tester").digest("hex"));
    await writeFile(marker, JSON.stringify({ port: 13738, token: "a".repeat(64) }));
    expect(await stageModelGateway("tester", stage)).toEqual({
      baseUrl: "http://127.0.0.1:13738",
      token: "a".repeat(64),
    });
    expect(await stageModelGateway("other", stage)).toBeUndefined();
    expect(
      await stageModelGateway("tester", { ...stage, MODAL_ENVIRONMENT: "main" }),
    ).toBeUndefined();
    await writeFile(marker, JSON.stringify({ port: "bad", token: "a".repeat(64) }));
    await expect(stageModelGateway("tester", stage)).rejects.toThrow(
      "Invalid stage model enrollment",
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

it.each([
  "tab-qa-1900000000000-aaaaaaaaaaaaaaaa",
  "leased-memory-1900000000000-m123",
  "leased-template-then-send-1900000000000-c123",
])("refuses deployment fallback at launch and on reuse for %s", async (actor) => {
  const dir = await mkdtemp(join(tmpdir(), "actor-lease-"));
  const stage = { MODAL_ENVIRONMENT: "test", DATA_DIR: dir };
  const actors = join(dir, "stage-model-acceptance", "actors");
  const marker = join(actors, createHash("sha256").update("tester").digest("hex"));
  const local = vi.fn(
    async (_url: string, _init: RequestInit) =>
      new Response(null, { status: 204, headers: { "x-lease-reply-check": "1" } }),
  );
  const account = {
    name: "Fixture",
    email: "kruit-sim-" + actor + "@example.com",
  };
  const findUnique = vi.fn().mockResolvedValue(account);
  const db = { user: { findUnique } } as never;
  vi.stubGlobal("fetch", local);
  try {
    const owner = await sessionOwner(db, "tester", stage);
    expect(findUnique).toHaveBeenCalledExactlyOnceWith({
      where: { id: "tester" },
      select: { name: true, email: true },
    });
    expect(owner).toEqual({ name: "Fixture", requiresStageLease: true });
    const launch = async () => {
      const gateway = await stageModelGateway("tester", stage);
      await verifyStageLease(owner?.requiresStageLease === true, gateway, "home");
      return gateway;
    };
    await mkdir(actors, { recursive: true });
    const lease = "d".repeat(32);
    const actorHash = createHash("sha256").update("tester").digest("hex");
    const dirLease = join(dir, "stage-model-acceptance", lease);
    const claim = join(marker + ".claim", "binding");
    const route = { port: 13009, token: "b".repeat(64), tabCap: 8, started: Date.now(), lease };
    const binding = JSON.stringify({ ...route, actorHash });
    await mkdir(dirLease);
    await mkdir(marker + ".claim");
    await writeFile(join(dirLease, "route.json"), JSON.stringify(route));
    await writeFile(claim, createHash("sha256").update(binding).digest("hex"));
    await writeFile(marker, binding);
    const spacePin = join(marker + ".claim", "space");
    const digest = createHash("sha256").update(binding).digest("hex");
    const pinned = createHash("sha256")
      .update(JSON.stringify([digest, "home"]))
      .digest("hex");
    await expect(launch()).rejects.toThrow();
    await writeFile(spacePin, pinned);
    const gateway = await launch();
    await expect(verifyStageLease(true, gateway, "other")).rejects.toThrow(/enrollment/);
    await expect(gateway?.reserveReplyCheck?.("other")).rejects.toThrow(/enrollment/);
    await writeFile(spacePin, "0".repeat(64));
    await expect(verifyStageLease(true, gateway, "home")).rejects.toThrow(/enrollment/);
    await writeFile(spacePin, pinned);
    await gateway?.reserveReplyCheck?.("home");
    expect(local).toHaveBeenLastCalledWith(
      "http://127.0.0.1:13009/lease-reply-check",
      expect.objectContaining({
        method: "POST",
        headers: { "x-api-key": route.token },
        redirect: "error",
      }),
    );
    local
      .mockResolvedValueOnce(
        new Response(null, { status: 204, headers: { "x-lease-reply-check": "1" } }),
      )
      .mockResolvedValueOnce(new Response(null, { status: 402 }));
    await expect(gateway?.reserveReplyCheck?.("home")).rejects.toThrow(/lease/);
    // A successful network response cannot revive an enrollment lost while waiting for it.
    local.mockImplementationOnce(async () => {
      await rm(marker);
      return new Response(null, { status: 204, headers: { "x-lease-reply-check": "1" } });
    });
    await expect(verifyStageLease(true, gateway, "home")).rejects.toThrow();
    await writeFile(marker, binding);
    const delayed = vi.spyOn(Date, "now").mockReturnValue(route.started + 45 * 60_000 - 1);
    try {
      local
        .mockResolvedValueOnce(
          new Response(null, { status: 204, headers: { "x-lease-reply-check": "1" } }),
        )
        .mockImplementationOnce(async () => {
          delayed.mockReturnValue(route.started + 45 * 60_000);
          return new Response(null, { status: 204 });
        });
      await expect(gateway?.reserveReplyCheck?.("home")).rejects.toThrow(/enrollment/);
    } finally {
      delayed.mockRestore();
    }
    const calls = local.mock.calls.length;
    await rm(marker);
    await expect(verifyStageLease(true, gateway, "home")).rejects.toThrow();
    await expect(gateway?.reserveReplyCheck?.("home")).rejects.toThrow();
    expect(local.mock.calls.length).toBe(calls);
    await expect(launch()).rejects.toThrow(/enrollment/);
    await writeFile(marker, binding);
    const clock = vi.spyOn(Date, "now").mockReturnValue(route.started + 45 * 60_000);
    try {
      await expect(verifyStageLease(true, gateway, "home")).rejects.toThrow(/enrollment/);
      await expect(launch()).rejects.toThrow(/enrollment/);
    } finally {
      clock.mockRestore();
    }
    await writeFile(marker, JSON.stringify({ ...route, tabCap: undefined }));
    await expect(launch()).rejects.toThrow(/enrollment/);
    await writeFile(marker, JSON.stringify({ ...route, actorHash: "f".repeat(64) }));
    await expect(launch()).rejects.toThrow();
    await writeFile(marker, binding);
    await writeFile(
      join(dirLease, "route.json"),
      JSON.stringify({ ...route, lease: "e".repeat(32) }),
    );
    await expect(launch()).rejects.toThrow();
    await writeFile(join(dirLease, "route.json"), JSON.stringify(route));
    await writeFile(claim, "0".repeat(64));
    await expect(launch()).rejects.toThrow();
    await writeFile(claim, createHash("sha256").update(binding).digest("hex"));
    local.mockResolvedValueOnce(new Response(null, { status: 204 }));
    await expect(launch()).rejects.toThrow(/lease/);
    local.mockRejectedValueOnce(new Error("server unavailable"));
    await expect(verifyStageLease(true, gateway, "home")).rejects.toThrow(/unavailable/);
    local.mockResolvedValueOnce(new Response(null, { status: 401 }));
    await expect(launch()).rejects.toThrow(/lease/);
    stage.DATA_DIR = "";
    await expect(launch()).rejects.toThrow(/enrollment/);
    findUnique.mockResolvedValueOnce(null);
    await expect(sessionOwner(db, "missing", stage)).rejects.toThrow(/account/);
    for (const email of [
      "normal@example.com",
      "kruit-sim-memory-1900000000000-m123@example.com",
      "kruit-sim-template-then-send-1900000000000-c123@example.com",
      account.email.replace("@example.com", "@example.org"),
      "kruit-sim-sender-1900000000000-abcd@example.com",
    ]) {
      findUnique.mockResolvedValueOnce({ ...account, email });
      expect((await sessionOwner(db, "ordinary", stage))?.requiresStageLease).toBe(false);
    }
    expect(await sessionOwner(db, "normal", { MODAL_ENVIRONMENT: "main" })).toEqual({
      name: "Fixture",
      requiresStageLease: false,
    });
    expect(findUnique).toHaveBeenLastCalledWith({
      where: { id: "normal" },
      select: { name: true },
    });
    await expect(verifyStageLease(false, undefined, "home")).resolves.toBeUndefined();
  } finally {
    vi.unstubAllGlobals();
    await rm(dir, { recursive: true, force: true });
  }
});
