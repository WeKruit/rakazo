import type { ArtifactStore } from "@rakazo/adapter-kit";
import type { Actor } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import { createDb, IsolationError } from "@rakazo/db";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { storeToolOutputArtifact } from "../../../packages/adapters/src/thread-artifacts.js";
import {
  createOwnedArtifact,
  deleteArtifactFamily,
  getOwnedArtifact,
  listArtifactFolders,
  listSpaceArtifacts,
} from "./artifacts.js";

const databaseUrl = process.env.DATABASE_URL;
const describePostgres =
  process.env.VERIFY_DATABASE && databaseUrl ? describe.sequential : describe.skip;

describePostgres("artifact upload nonce (PostgreSQL)", () => {
  const suffix = `${process.pid}-${Date.now()}`;
  const userId = `artifact-nonce-user-${suffix}`;
  const organizationId = `artifact-nonce-org-${suffix}`;
  const spaceId = `artifact-nonce-space-${suffix}`;
  const actor: Actor = {
    userId,
    spaceId,
    email: `${userId}@rakazo.test`,
    isDeploymentOwner: false,
  };
  const stored = new Map<string, Uint8Array>();
  let puts = 0;
  const artifacts = {
    async put(input: { bytes: Uint8Array }) {
      puts += 1;
      const id = `blob-${puts}`;
      stored.set(id, input.bytes);
      return { id };
    },
    async get(id: string) {
      const bytes = stored.get(id);
      if (!bytes) throw Object.assign(new Error("Missing uploaded bytes"), { code: "ENOENT" });
      return bytes;
    },
    async remove(id: string) {
      stored.delete(id);
    },
  } as unknown as ArtifactStore;
  let prisma: PrismaClient;
  let close: () => Promise<void>;
  let botId: string;
  let otherBotId: string;
  const upload = (clientNonce: string | undefined, target: { botId: string; groupId?: string }) =>
    createOwnedArtifact({ prisma, artifacts }, actor, {
      ...target,
      name: "notes.txt",
      mimeType: "text/plain",
      contentBase64: Buffer.from("hello").toString("base64"),
      clientNonce,
    });

  beforeAll(async () => {
    const db = createDb(databaseUrl!);
    prisma = db.prisma;
    close = async () => {
      await db.prisma.$disconnect();
      await db.pool.end();
    };
    await prisma.user.create({
      data: { id: userId, name: userId, email: `${userId}@rakazo.test`, emailVerified: false },
    });
    await prisma.organization.create({
      data: { id: organizationId, name: "Nonce Org", slug: organizationId, createdAt: new Date() },
    });
    await prisma.space.create({
      data: { id: spaceId, organizationId, name: "General", isDefault: true },
    });
    botId = (await prisma.bot.create({ data: { spaceId, userId, name: "Chief", color: "blue" } }))
      .id;
    otherBotId = (
      await prisma.bot.create({ data: { spaceId, userId, name: "Scout", color: "green" } })
    ).id;
  });

  afterAll(async () => {
    if (!prisma) return;
    await prisma.organization.deleteMany({ where: { id: organizationId } });
    await prisma.user.deleteMany({ where: { id: userId } });
    await close();
  });

  it("returns the artifact a retried upload already created", async () => {
    const first = await upload("send-1:0", { botId });
    const retry = await upload("send-1:0", { botId });
    expect(retry).toEqual(first);
    expect(await prisma.artifact.count({ where: { spaceId, clientNonce: "send-1:0" } })).toBe(1);
    expect(stored.size).toBe(1);
  });

  it("creates one artifact when two retries of an upload race", async () => {
    const [a, b] = await Promise.all([
      upload("send-2:0", { botId }),
      upload("send-2:0", { botId }),
    ]);
    expect(a.id).toBe(b.id);
    expect(await prisma.artifact.count({ where: { spaceId, clientNonce: "send-2:0" } })).toBe(1);
    expect(stored.size).toBe(2);
  });

  it("replays one artifact when retries of a group upload race under different member bots", async () => {
    const group = await prisma.chatGroup.create({ data: { spaceId, userId, name: "Race" } });
    const uploads = await Promise.all(
      [botId, otherBotId, botId, otherBotId].map((member) =>
        upload("send-5:0", { botId: member, groupId: group.id }),
      ),
    );
    expect(new Set(uploads.map((artifact) => artifact.id)).size).toBe(1);
    expect(await prisma.artifact.count({ where: { spaceId, clientNonce: "send-5:0" } })).toBe(1);
  });

  it("refuses a nonce reused for another chat", async () => {
    await upload("send-3:0", { botId });
    await expect(upload("send-3:0", { botId: otherBotId })).rejects.toBeInstanceOf(IsolationError);
  });
  it("repairs legacy missing bytes only from the exact original, and preserves both identity and versions on a racing retry", async () => {
    const nonce = "legacy-missing";
    const file = await upload(nonce, { botId });
    const row = await prisma.artifact.findUniqueOrThrow({ where: { id: file.id } });
    stored.delete(row.storageKey);
    const input = {
      botId,
      name: row.name,
      mimeType: row.mimeType,
      clientNonce: nonce,
      contentBase64: Buffer.from("other").toString("base64"),
    };
    const before = puts;
    await expect(createOwnedArtifact({ prisma, artifacts }, actor, input)).rejects.toThrow(
      "original file",
    );
    const failing: ArtifactStore = {
      ...artifacts,
      async get() {
        throw new Error("Temporary storage outage");
      },
    };
    await expect(createOwnedArtifact({ prisma, artifacts: failing }, actor, input)).rejects.toThrow(
      "Temporary storage outage",
    );
    expect(puts).toBe(before);
    const [a, b] = await Promise.all([upload(nonce, { botId }), upload(nonce, { botId })]);
    expect([a, b]).toEqual([file, file]);
    expect(
      await getOwnedArtifact({ prisma, artifacts }, actor, { botId, artifactId: file.id }),
    ).toMatchObject({ contentBase64: Buffer.from("hello").toString("base64") });
    const keys = await prisma.artifact.findMany({
      where: { spaceId },
      select: { storageKey: true },
    });
    expect(new Set(stored.keys())).toEqual(new Set(keys.map((key) => key.storageKey)));
  });

  it("honors deletion while a replay is preparing a replacement for missing bytes", async () => {
    const input = {
      botId,
      name: "deleted.txt",
      mimeType: "text/plain",
      clientNonce: "delete-during-repair",
      contentBase64: Buffer.from("original").toString("base64"),
    };
    const { id } = await createOwnedArtifact({ prisma, artifacts }, actor, input);
    const { storageKey } = await prisma.artifact.findUniqueOrThrow({ where: { id } });
    stored.delete(storageKey);
    const before = new Set(stored.keys());
    let ready!: () => void;
    let resume!: () => void;
    const prepared = new Promise<void>((resolve) => {
      ready = resolve;
    });
    const release = new Promise<void>((resolve) => {
      resume = resolve;
    });
    const repair = createOwnedArtifact(
      {
        prisma,
        artifacts: {
          ...artifacts,
          async put(file, context) {
            const replacement = await artifacts.put(file, context);
            ready();
            await release;
            return replacement;
          },
        },
      },
      actor,
      input,
    );
    await prepared;
    try {
      await deleteArtifactFamily({ prisma, artifacts }, actor, { familyId: id });
    } finally {
      resume();
    }
    await expect(repair).rejects.toBeInstanceOf(IsolationError);
    expect(await prisma.artifact.count({ where: { id } })).toBe(0);
    expect(new Set(stored.keys())).toEqual(before);
  });

  it("recovers concurrent same-name versions when their COMMIT acknowledgements are lost", async () => {
    const lostAck = {
      artifact: prisma.artifact,
      $transaction: async (write: Parameters<PrismaClient["$transaction"]>[0]) => {
        await prisma.$transaction(write);
        throw new Error("Lost COMMIT acknowledgement");
      },
    } as PrismaClient;
    const inputs = [undefined, "ack-version"].map((clientNonce, i) => ({
      botId,
      name: "ack.txt",
      mimeType: "text/plain",
      clientNonce,
      contentBase64: Buffer.from("version " + i).toString("base64"),
    }));
    const uploaded = await Promise.all(
      inputs.map((input) => createOwnedArtifact({ prisma: lostAck, artifacts }, actor, input)),
    );
    expect(uploaded.map((file) => file.version).sort()).toEqual([1, 2]);
    for (const [i, file] of uploaded.entries()) {
      const read = await getOwnedArtifact({ prisma, artifacts }, actor, {
        botId,
        artifactId: file.id,
      });
      expect(read.contentBase64).toBe(inputs[i]!.contentBase64);
    }
    expect(await createOwnedArtifact({ prisma, artifacts }, actor, inputs[1]!)).toEqual(
      uploaded[1],
    );
    expect(await prisma.artifact.count({ where: { spaceId, name: "ack.txt" } })).toBe(2);
    const duplicateInput = { ...inputs[0]!, clientNonce: "ack-duplicate" };
    const duplicates = await Promise.all(
      [1, 2, 3].map(() =>
        createOwnedArtifact({ prisma: lostAck, artifacts }, actor, duplicateInput),
      ),
    );
    expect(new Set(duplicates.map((file) => file.id)).size).toBe(1);
    const file = await getOwnedArtifact({ prisma, artifacts }, actor, {
      botId,
      artifactId: duplicates[0]!.id,
    });
    expect(file.contentBase64).toBe(duplicateInput.contentBase64);
    expect(await prisma.artifact.count({ where: { spaceId, name: "ack.txt" } })).toBe(3);
  });
  it("shows the recruiter one folder per role and hides the server's own tool-output copies", async () => {
    const role = await prisma.chatGroup.create({
      data: { spaceId, userId, name: "Payments Lead" },
    });
    const jd = await createOwnedArtifact({ prisma, artifacts }, actor, {
      botId,
      groupId: role.id,
      name: "payments-lead-jd.pdf",
      mimeType: "application/pdf",
      contentBase64: Buffer.from("%PDF-1.4 jd").toString("base64"),
    });
    const copy = await storeToolOutputArtifact(
      { prisma, artifacts },
      {
        spaceId,
        userId,
        botId,
        groupId: role.id,
        runId: `run-tool-output-${suffix}`,
        toolName: "people_search",
        executionId: `exec-${suffix}`,
        text: "a long provider result",
      },
    );
    expect(copy).toBeDefined();
    expect(await prisma.artifact.findUnique({ where: { id: copy!.artifactId } })).toMatchObject({
      internal: true,
    });

    const inRole = await listSpaceArtifacts({ prisma }, actor, { groupId: role.id });
    expect(inRole.items.map((item) => item.id)).toEqual([jd.id]);
    const outside = await listSpaceArtifacts({ prisma }, actor, { groupId: null });
    expect(outside.items.every((item) => item.groupId === null)).toBe(true);

    const folders = await listArtifactFolders({ prisma }, actor, {});
    expect(folders.find((folder) => folder.groupId === role.id)).toMatchObject({
      name: "Payments Lead",
      archived: false,
      fileCount: 1,
    });
  });
});
