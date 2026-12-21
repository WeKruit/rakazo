import { createThreadMessageInTransaction } from "@rakazo/db"
import { createBotSectionInTransaction } from "@rakazo/domain/accounts";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { copyRecruiterMessageToRole, openRoleGroup } from "./role-start.js";

vi.mock("@rakazo/domain/conversations", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@rakazo/domain/conversations")>()),
  lockSpaceForContentCreation: vi.fn(),
  createGroupInTransaction: vi.fn(async () => ({
    id: "group",
    sectionId: null,
    thread: { id: "t-role", activeRecruitingRoleId: null },
  })),
  appendEventInTransaction: vi.fn(async () => ({ seq: 7 })),
}));
vi.mock("@rakazo/domain/roles", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@rakazo/domain/roles")>()),
  openRecruitingRoleInTransaction: vi.fn(async () => ({ role: { id: "role" } })),
}));
vi.mock("@rakazo/domain/accounts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@rakazo/domain/accounts")>()),
  createBotSectionInTransaction: vi.fn(async () => ({ id: "section", name: "Cedar" })),
}));
vi.mock("@rakazo/db", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@rakazo/db")>()),
  withTransactionRetry: (fn: () => unknown) => fn(),
  createThreadMessageInTransaction: vi.fn(async (_tx: unknown, input: { blocks: unknown }) => ({
    id: "msg-role",
    ...input,
  })),
}));

function deps(source: unknown, already: unknown = null) {
  const tx = {
    $queryRaw: vi.fn(async () => []),
    message: { findUnique: vi.fn(async () => already) },
  };
  return {
    tx,
    deps: {
      prisma: {
        message: {
          findMany: vi.fn(async ({ cursor, where }: { cursor: { id: string }; where: { id?: { in: string[] } } }) => {
            const rows = (source ? [source].flat() : []) as { id: string }[];
            const at = rows.findIndex((row) => row.id === cursor.id);
            return at < 0 ? [] : rows.slice(at).filter(row => !where.id || where.id.in.includes(row.id));
          }),
        },
        $transaction: (fn: (t: typeof tx) => unknown) => fn(tx),
      },
      events: { notify: vi.fn(async () => undefined) },
    },
  };
}

const run = { spaceId: "s", userId: "u", threadId: "t-global", sourceMessageId: "m-1" };
const role = { threadId: "t-role", botId: "bot-main", deliveryKey: "k", askedMessageId: "m-1" };
const mine = {
  id: "m-1",
  role: "user",
  botId: null,
  clientNonce: null,
  externalTranscriptFor: null,
};
const copiedBlocks = () => vi.mocked(createThreadMessageInTransaction).mock.lastCall?.[1].blocks;

describe("openRoleGroup", () => {
  const request = { ...run, title: "Engineer", askedMessageId: mine.id, botIds: ["bot-main"] };

  function opening() {
    const tx = {
      message: { findMany: async () => [{ ...mine, blocks: [{ kind: "text", text: "JD" }] }] },
      $queryRaw: async () => [],
    };
    const prisma = { $transaction: (fn: (t: typeof tx) => unknown) => fn(tx) };
    return { tx, prisma: prisma as unknown as Parameters<typeof openRoleGroup>[0] };
  }

  beforeEach(() => vi.mocked(createBotSectionInTransaction).mockClear());

  it("files the named employer before committing the opening and returns its canonical name", async () => {
    const { tx, prisma } = opening();
    const result = await openRoleGroup(prisma, { ...request, client: "cedar" });
    expect(createBotSectionInTransaction).toHaveBeenCalledWith(
      tx,
      expect.objectContaining({ userId: "u", spaceId: "s" }),
      { groupId: "group", name: "cedar", opening: { clientUrl: undefined } },
    );
    expect(result.client).toBe("Cedar");
  });

  it("does not silently open an unfiled role after a failed client write", async () => {
    const { prisma } = opening();
    vi.mocked(createBotSectionInTransaction).mockRejectedValueOnce(new Error("client conflict"));
    await expect(openRoleGroup(prisma, { ...request, client: "cedar" })).rejects.toThrow("client conflict");
  });

  it("leaves an unnamed brief unfiled", async () => {
    const { prisma } = opening();
    await expect(openRoleGroup(prisma, request)).resolves.toMatchObject({ client: null });
    expect(createBotSectionInTransaction).not.toHaveBeenCalled();
  });
});

describe("copyRecruiterMessageToRole", () => {
  beforeEach(() => vi.mocked(createThreadMessageInTransaction).mockClear());

  it("requires the artifact id when two attached briefs have the same name", async () => {
    const files = ["one", "two"].map(artifactId => ({
      kind: "file", name: "JD.pdf", size: 10, mimeType: "application/pdf", artifactId,
    }));
    const { deps: d } = deps({ ...mine, blocks: files });
    const copy = (materialRef: string) => copyRecruiterMessageToRole(d as never, run, { ...role, materialRef });
    await expect(copy("JD.pdf")).rejects.toThrow("materialRef");
    expect(createThreadMessageInTransaction).not.toHaveBeenCalled();
    await copy("two");
    expect(copiedBlocks()).toEqual(files);
  });

  it("copies the recruiter's own words into the role and returns the request", async () => {
    const { deps: d } = deps({
      ...mine,
      blocks: [
        {
          kind: "text",
          text: "Open an agent engineer role",
          recruitingContext: { roleTitle: "Kruit" },
        },
      ],
    });
    expect(await copyRecruiterMessageToRole(d as never, run, role)).toMatch(/message above/);
    // The global conversation's chat context does not belong to the new role.
    expect(copiedBlocks()).toEqual([{ kind: "text", text: "Open an agent engineer role" }]);
    expect(d.events.notify).toHaveBeenCalledWith("t-role", 7);
  });

  it("copies the earlier message with the JD when the latest only says to go on (staging 2026-11-26, stop-then-continue)", async () => {
    const { deps: d } = deps([
      { ...mine, id: "m-2", blocks: [{ kind: "text", text: "继续吧" }] },
      { ...mine, id: "m-1", blocks: [{ kind: "text", text: "高级数据工程师，上海，5 年以上" }] },
      { ...mine, id: "m-0", blocks: [{ kind: "text", text: "你好" }] },
    ]);
    await copyRecruiterMessageToRole(d as never, run, {
      ...role,
      askedMessageId: "m-2",
      earlierMessages: 1,
    });
    expect(copiedBlocks()).toEqual([
      { kind: "text", text: "高级数据工程师，上海，5 年以上" },
      { kind: "text", text: "继续吧" },
    ]);
  });

  it("copies the request a card was asked on with its answer (branch play 2026-11-28, long-search-finishes)", async () => {
    const { deps: d } = deps([
      { ...mine, id: "unread", blocks: [{ kind: "text", text: "Other open role" }] },
      { ...mine, id: "m-2", blocks: [{ kind: "text", text: "allow" }] },
      { ...mine, id: "different", blocks: [{ kind: "text", text: "Unrelated file" }] },
      { ...mine, id: "m-1", blocks: [{ kind: "text", text: "找20位 SRE，Austin现场" }] },
      { ...mine, id: "m-0", blocks: [{ kind: "text", text: "你好" }] },
    ]);
    await copyRecruiterMessageToRole(d as never, run, {
      ...role,
      askedMessageId: "m-2",
      originalRequestId: "m-1",
    });
    expect(copiedBlocks()).toEqual([
      { kind: "text", text: "找20位 SRE，Austin现场" },
      { kind: "text", text: "allow" },
    ]);
  });

  it("delivers separately referenced instructions and material in their original order", async () => {
    const message = (id: string, seq: number) => ({
      ...mine, id, seq, blocks: [{ kind: "text", text: id }],
    });
    const { deps: d } = deps([message("now", 7), message("file", 4), message("original", 2)]);
    await copyRecruiterMessageToRole(d as never, run, {
      ...role, askedMessageId: "now", materialMessageIds: ["file", "original"], originalRequestId: "original",
    });
    expect(copiedBlocks()).toEqual(["original", "file", "now"].map(text => ({ kind: "text", text })));
  });

  it("forwards only the selected brief and correction before the latest request in one read", async () => {
    const rows = ["A", "B", "C", "D", "E"].map((id, seq) => ({
      ...mine, id, seq, blocks: [{ kind: "text", text: id }],
    }));
    const { deps: d } = deps(rows.reverse());
    const copy = (materialMessageIds: string[]) => copyRecruiterMessageToRole(d as never, run, {
      ...role, askedMessageId: "D", materialMessageIds, earlierMessages: 3,
    });
    await copy(["B", "A", "B"]);
    expect(copiedBlocks()).toEqual(["A", "B", "D"].map(text => ({ kind: "text", text })));
    expect(d.prisma.message.findMany).toHaveBeenCalledTimes(1);
    for (const invalid of ["missing", "D", "E"])
      await expect(copy(["A", invalid])).rejects.toThrow("earlier material");
    expect(createThreadMessageInTransaction).toHaveBeenCalledTimes(1);
  });

  it("does not forward a confirmation alone if its original request is unavailable", async () => {
    const { deps: d } = deps({ ...mine, blocks: [{ kind: "text", text: "go ahead" }] });
    await expect(copyRecruiterMessageToRole(d as never, run, {
      ...role, originalRequestId: "missing",
    })).rejects.toThrow("original recruiter request");
    expect(createThreadMessageInTransaction).not.toHaveBeenCalled();
  });

  it("names the role when the message asks for several at once (simulated 2026-11-16, honest-limits)", async () => {
    const { deps: d } = deps({
      ...mine,
      blocks: [{ kind: "text", text: "那帮我现在建，Java、Android、data engineer 三个" }],
    });
    const request = await copyRecruiterMessageToRole(d as never, run, { ...role, title: "Java" });
    expect(request).toContain("New role: Java.");
    expect(request).toContain("Act on and report only the portion assigned to this role");
  });

  it("starts the role from a JD sent only as a file", async () => {
    const file = {
      kind: "file",
      name: "jd.docx",
      size: 10,
      mimeType: "application/msword",
      artifactId: "a1",
    };
    const { deps: d } = deps({ ...mine, blocks: [file] });
    // The role's run receives only its request, so the file goes in by its id.
    expect(await copyRecruiterMessageToRole(d as never, run, role)).toContain(
      "Files the recruiter attached: jd.docx (artifact a1).",
    );
    expect(copiedBlocks()).toEqual([file]);
  });

  it("does not copy twice for the same call", async () => {
    const { deps: d } = deps(
      { ...mine, blocks: [{ kind: "text", text: "x" }] },
      { id: "msg-role" },
    );
    expect(await copyRecruiterMessageToRole(d as never, run, role)).toBeDefined();
    expect(createThreadMessageInTransaction).not.toHaveBeenCalled();
  });

  it("uses the recruiter's latest message, skipping teammates' messages", async () => {
    const { deps: d } = deps([
      { ...mine, id: "bot", blocks: [{ kind: "bot_message_received", text: "x" }] },
      { ...mine, blocks: [{ kind: "text", text: "Open role 5" }] },
      { ...mine, id: "m-0", blocks: [{ kind: "text", text: "Open role 4" }] },
    ]);
    await copyRecruiterMessageToRole(d as never, run, role);
    expect(copiedBlocks()).toEqual([{ kind: "text", text: "Open role 5" }]);
  });
});
