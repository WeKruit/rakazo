import { buildSkillMd, parseSkillMd, recruitingAgentScope, serializeComposerPrompt } from "@rakazo/core";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  expandForcedSkill,
  expandRoutineSkills,
  forcedSkillInvocation,
  formatAgentSkillsListing,
  skillAtLocation,
  skillsForAgent,
} from "./agent-skills.js";
import { BUILTIN_AGENT_SKILLS } from "./builtin-skills.js";
import {
  listAgentSkillRecords,
  skillCreateFromTool,
  skillFileFromTool,
  skillUpdateFromTool,
} from "./skill-tools.js";

const at = (name: string) => `skills/${name}/SKILL.md`;

function makePrisma(
  rows: Array<Record<string, unknown>> = [],
  taught: Array<Record<string, unknown>> = [],
) {
  const store = [...rows];
  return {
    agentSkill: {
      findMany: vi.fn(async ({ where }: { where?: Record<string, string> } = {}) =>
        store
          .filter((row) => {
            if (!where) return true;
            if (where.spaceId && row.spaceId !== where.spaceId) return false;
            if (where.userId && row.userId !== where.userId) return false;
            return true;
          })
          .map((row) => ({ ...row })),
      ),
      create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
        const row = {
          id: `skill-${store.length + 1}`,
          revision: 1,
          createdAt: new Date(),
          updatedAt: new Date(),
          source: "user",
          ...data,
        };
        store.push(row);
        return row;
      }),
      update: vi.fn(
        async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => {
          const index = store.findIndex((row) => row.id === where.id);
          if (index < 0) throw new Error("missing");
          store[index] = { ...store[index], ...data, updatedAt: new Date() };
          return store[index];
        },
      ),
      updateMany: vi.fn(
        async ({
          where,
          data,
        }: {
          where: Record<string, string>;
          data: Record<string, unknown>;
        }) => {
          const index = store.findIndex(
            (row) =>
              row.id === where.id &&
              row.spaceId === where.spaceId &&
              row.userId === where.userId &&
              row.source === where.source,
          );
          if (index < 0) return { count: 0 };
          store[index] = {
            ...store[index],
            ...data,
            revision: Number(store[index]!.revision) + 1,
            updatedAt: new Date(),
          };
          return { count: 1 };
        },
      ),
      delete: vi.fn(async ({ where }: { where: { id: string } }) => {
        const index = store.findIndex((row) => row.id === where.id);
        if (index < 0) throw new Error("missing");
        const [removed] = store.splice(index, 1);
        return removed;
      }),
      deleteMany: vi.fn(async ({ where }: { where: Record<string, string> }) => {
        const index = store.findIndex(
          (row) =>
            row.id === where.id &&
            row.spaceId === where.spaceId &&
            row.userId === where.userId &&
            row.source === where.source,
        );
        if (index < 0) return { count: 0 };
        store.splice(index, 1);
        return { count: 1 };
      }),
    },
    taughtSkill: {
      findMany: vi.fn(async ({ where }: { where: Record<string, string> }) =>
        taught.filter(
          (row) =>
            row.userId === where.userId &&
            row.botId === where.botId &&
            row.spaceId === where.spaceId &&
            row.status === where.status,
        ),
      ),
    },
    _store: store,
  };
}

const owner = { spaceId: "ws-1", userId: "user-1" };

describe("skill tools", () => {
  let prisma: ReturnType<typeof makePrisma>;

  beforeEach(() => {
    prisma = makePrisma();
  });

  it("keeps a picker identity out of the request and resolves only the chosen revision", () => {
    const personal = { id: "private-row", revision: 2, source: "user" as const, readOnly: false,
      name: "Daily", description: "Review", content: "Private steps" };
    const product = { ...personal, id: "builtin:Daily", revision: undefined, source: "builtin" as const,
      readOnly: true, content: "Product steps" };
    const command = serializeComposerPrompt("the notes", personal, []);
    expect(command).toBe("/Daily\nthe notes");
    expect(serializeComposerPrompt("the notes", product, [])).toBe(command);
    const selected = { id: personal.id, revision: personal.revision };
    const privateText = forcedSkillInvocation(command, [product, personal], selected);
    expect(privateText).toContain(personal.content);
    expect(privateText).not.toContain(personal.id);
    expect(forcedSkillInvocation(command, [personal, product], { id: product.id, revision: 1 })).toContain(product.content);
    expect(forcedSkillInvocation(command, [personal, product])).toContain(personal.content);
    for (const stale of [{ ...personal, revision: 3 }, { ...personal, id: "replacement" }]) {
      expect(forcedSkillInvocation(command, [product, stale], selected)).toBeUndefined();
    }
    expect(forcedSkillInvocation(command, [product], selected)).toBeUndefined();
  });

  it("creates, reads and updates user skills", async () => {
    const created = await skillCreateFromTool(prisma as never, owner, {
      name: "Daily standup",
      description: "Prepare standup notes",
      body: "1. Summarize yesterday.\n2. List blockers.",
    });
    expect(created).toMatchObject({ ok: true, name: "Daily standup" });

    const read = await skillFileFromTool(prisma as never, owner, at("personal/skill-1/1"));
    expect(String(read?.content)).toContain("Summarize yesterday");

    const updated = await skillUpdateFromTool(prisma as never, owner, {
      name: "Daily standup",
      description: "Updated when-to-use",
    });
    expect(updated).toMatchObject({ ok: true, description: "Updated when-to-use" });
    expect(prisma.agentSkill.updateMany.mock.calls[0]?.[0].where).toMatchObject({
      ...owner, id: created.id, source: "user", revision: 1, roleIds: { isEmpty: true }, enabled: true,
    });
    expect(await skillUpdateFromTool(prisma as never, { ...owner, userId: "other" }, {
      skillId: String(created.id), body: "overwrite",
    })).toMatchObject({ error: expect.any(String) });
    expect(prisma.agentSkill.updateMany).toHaveBeenCalledTimes(1);
  });

  it("preserves extra frontmatter keys on update", async () => {
    const content = buildSkillMd({
      name: "Review PR",
      description: "Review a pull request",
      body: "1. Read the diff.",
      frontmatter: { compatibility: "cursor", "allowed-tools": ["shell"] },
    });
    await skillCreateFromTool(prisma as never, owner, { content });
    await skillUpdateFromTool(prisma as never, owner, {
      name: "Review PR",
      body: "1. Read the diff.\n2. Leave comments.",
    });
    const read = await skillFileFromTool(prisma as never, owner, at("personal/skill-1/2"));
    expect(String(read?.content)).toContain("compatibility: cursor");
    expect(String(read?.content)).toContain("Leave comments");
  });

  it("renames only via newName, not the name lookup key", async () => {
    const created = await skillCreateFromTool(prisma as never, owner, {
      name: "Original",
      description: "Keep name unless newName",
      body: "body",
    });
    const skillId = String(created.id);
    const mistyped = await skillUpdateFromTool(prisma as never, owner, {
      skillId,
      name: "Should not apply",
      description: "still original name",
    });
    expect(mistyped).toMatchObject({ ok: true, name: "Original" });

    const renamed = await skillUpdateFromTool(prisma as never, owner, {
      skillId,
      newName: "Renamed",
    });
    expect(renamed).toMatchObject({ ok: true, name: "Renamed" });
  });

  it("scopes list to the owner workspace and injects catalog lines", async () => {
    prisma = makePrisma([
      {
        id: "other-1",
        spaceId: "ws-2",
        userId: "user-2",
        name: "Other workspace skill",
        description: "not visible",
        content: buildSkillMd({
          name: "Other workspace skill",
          description: "not visible",
          body: "x",
        }),
        source: "user",
      },
    ]);
    await skillCreateFromTool(prisma as never, owner, {
      name: "Daily standup",
      description: "Prepare standup notes",
      body: "steps",
    });
    const records = await listAgentSkillRecords(prisma as never, owner);
    expect(records.map((row) => row.name)).toContain("Daily standup");
    expect(records.map((row) => row.name)).not.toContain("Other workspace skill");
    // Pi's agentskills.io listing (pi-agent-core harness/system-prompt.js).
    const listing = formatAgentSkillsListing(records);
    expect(listing).toContain("<name>Daily standup</name>");
    expect(listing).toContain("<description>Prepare standup notes</description>");
    expect(listing).toContain("<location>skills/personal/skill-2/1/SKILL.md</location>");
    expect(formatAgentSkillsListing([])).toBeUndefined();
  });

  it("lists no skill marked disable-model-invocation, which only a forced /Name loads", () => {
    // Pi: loadSkillFromFile sets disableModelInvocation, formatSkillsForSystemPrompt hides it.
    const manual = {
      name: "Quarterly report",
      description: "Use when the recruiter types /Quarterly report",
      source: "user" as const,
      readOnly: false,
      content: buildSkillMd({
        name: "Quarterly report",
        description: "Use when the recruiter types /Quarterly report",
        body: "1. Read the roles.",
        frontmatter: { "disable-model-invocation": true },
      }),
    };
    expect(formatAgentSkillsListing([manual])).toBeUndefined();
    expect(expandForcedSkill("/Quarterly report", [manual])).toContain("1. Read the roles.");
  });

  it("lists the user's own skills to role agents, never to the conversation across roles", () => {
    const own = [{ name: "Follow-up template", source: "user" as const }];
    const main = { name: "Main", spawnKey: "recruiting:space:main" };
    expect(skillsForAgent(own, recruitingAgentScope(main, "role-group"))).toEqual(own);
    expect(skillsForAgent(own, recruitingAgentScope(main, "recruiting-global-user"))).toEqual([]);
  });

  it("reads a listed skill at the location the listing advertises", async () => {
    // Branch play 11-28 (step C): read_file of the listed location failed 26 times; Pi's listing
    // tells the model to read the skill file there.
    await skillCreateFromTool(prisma as never, owner, {
      name: "Daily standup",
      description: "Prepare standup notes",
      body: "1. Summarize yesterday.",
    });
    const read = await skillFileFromTool(
      prisma as never,
      owner,
      "skills/personal/skill-1/1/SKILL.md",
    );
    expect(read).toMatchObject({ path: "skills/personal/skill-1/1/SKILL.md" });
    expect(String(read?.content)).toContain("Summarize yesterday");
    expect(
      await skillFileFromTool(prisma as never, owner, "./skills/personal/skill-1/1/SKILL.md"),
    ).toMatchObject({ content: read?.content });
    expect(
      await skillFileFromTool(prisma as never, owner, "skills/Missing/SKILL.md"),
    ).toBeUndefined();
    expect(
      await skillFileFromTool(prisma as never, owner, "notes/Daily standup/SKILL.md"),
    ).toBeUndefined();
  });

  it("rejects updates to plugin and builtin skills", async () => {
    prisma = makePrisma([
      {
        id: "plugin-1",
        spaceId: owner.spaceId,
        userId: owner.userId,
        name: "Plugin recipe",
        description: "From a plugin",
        content: buildSkillMd({
          name: "Plugin recipe",
          description: "From a plugin",
          body: "do not edit",
        }),
        source: "plugin",
      },
    ]);
    expect(
      await skillUpdateFromTool(prisma as never, owner, {
        name: "Plugin recipe",
        description: "hijack",
      }),
    ).toEqual({ error: "This skill is read-only here." });
  });

  it("ships builtin skills as valid, readable, read-only SKILL.md records", async () => {
    expect(BUILTIN_AGENT_SKILLS.map((skill) => skill.name)).toContain("Interrogate");
    for (const skill of BUILTIN_AGENT_SKILLS) {
      const parsed = parseSkillMd(skill.content);
      expect(parsed).toMatchObject({ name: skill.name, description: skill.description });
      // Agent Skills' description limit, which Pi's loader enforces.
      expect(skill.description.length).toBeLessThanOrEqual(1024);
    }
    // / picker truncates at 72; keep this one short so "review only" stays visible.
    expect(
      BUILTIN_AGENT_SKILLS.find((skill) => skill.name === "Interrogate")!.description.length,
    ).toBeLessThanOrEqual(72);

    const records = await listAgentSkillRecords(prisma as never, owner);
    const interrogate = records.find((row) => row.name === "Interrogate");
    expect(interrogate).toMatchObject({
      id: "builtin:Interrogate",
      source: "builtin",
      readOnly: true,
    });
    expect(formatAgentSkillsListing(records)).toContain("<name>Interrogate</name>");
    expect(formatAgentSkillsListing(records)).toContain("Review only");

    const read = await skillFileFromTool(prisma as never, owner, at("interrogate"));
    expect(String(read?.content)).toContain("Do not modify files");

    expect(
      await skillUpdateFromTool(prisma as never, owner, {
        name: "Interrogate",
        description: "hijack",
      }),
    ).toEqual({ error: "This skill is read-only here." });
  });

  it.each(["interrogate", " Interrogate "])("preserves a saved skill named %j", async (name) => {
    prisma = makePrisma([
      {
        id: "legacy-1",
        spaceId: owner.spaceId,
        userId: owner.userId,
        name,
        description: "my review recipe",
        content: buildSkillMd({
          name,
          description: "my review recipe",
          body: "my steps",
        }),
        source: "user",
      },
    ]);

    const records = await listAgentSkillRecords(prisma as never, owner);
    expect(records.filter((skill) => skill.name.trim().toLowerCase() === "interrogate")).toEqual([
      expect.objectContaining({
        id: "legacy-1",
        source: "user",
        readOnly: false,
      }),
      expect.objectContaining({ id: "builtin:Interrogate" }),
    ]);
    expect(
      String((await skillFileFromTool(prisma as never, owner, at("personal/legacy-1/1")))?.content),
    ).toContain("my steps");
    expect(
      await skillUpdateFromTool(prisma as never, owner, {
        name: "Interrogate",
        description: "still mine",
      }),
    ).toMatchObject({ ok: true });
  });

  it("lists a bot's taught skill as an ordinary read-only skill, only for that bot", async () => {
    const playbook = {
      whenToUse: "Weekly pipeline report",
      inputs: [],
      steps: ["Open the tracker", "Count new candidates"],
      howToCheck: "Totals match",
      whatToReturn: "A short summary",
      approvalBoundaries: "Read only",
      failureHandling: "Say what failed",
    };
    prisma = makePrisma(
      [],
      [
        {
          id: "t1",
          userId: owner.userId,
          botId: "bot-1",
          spaceId: owner.spaceId,
          status: "saved",
          name: "Pipeline report",
          goal: "Report",
          playbook,
        },
        {
          id: "t2",
          userId: owner.userId,
          botId: "bot-2",
          spaceId: owner.spaceId,
          status: "saved",
          name: "Other bot",
          goal: "x",
          playbook,
        },
        {
          id: "t3",
          userId: owner.userId,
          botId: "bot-1",
          spaceId: owner.spaceId,
          status: "draft",
          name: "Draft",
          goal: "x",
          playbook,
        },
      ],
    );
    const reader = { ...owner, botId: "bot-1" };
    const records = await listAgentSkillRecords(prisma as never, reader);
    expect(
      (
        await listAgentSkillRecords(prisma as never, {
          ...reader,
          userId: "other",
        })
      ).some((row) => row.id === "taught:t1"),
    ).toBe(false);
    expect(records.filter((row) => row.id.startsWith("taught:"))).toEqual([
      expect.objectContaining({
        id: "taught:t1",
        name: "Pipeline report",
        description: "Weekly pipeline report",
        source: "user",
        readOnly: true,
      }),
    ]);
    expect(formatAgentSkillsListing(records)).toContain("<name>Pipeline report</name>");
    const read = await skillFileFromTool(prisma as never, reader, at("personal/taught:t1/1"));
    expect(parseSkillMd(String(read?.content))).toMatchObject({
      name: "Pipeline report",
      body: expect.stringContaining("2. Count new candidates"),
    });
    expect(
      await skillFileFromTool(prisma as never, owner, at("personal/taught:t1/1")),
    ).toBeUndefined();
    // A written SKILL.md never overwrites the taught recording.
    expect(
      await skillUpdateFromTool(prisma as never, reader, {
        name: "Pipeline report",
        description: "hijack",
      }),
    ).toEqual({ error: "This skill is read-only here." });
    expect(
      await skillCreateFromTool(prisma as never, reader, {
        name: "pipeline report",
        description: "copy",
        body: "steps",
      }),
    ).toEqual({ error: 'A skill named "Pipeline report" already exists.' });
  });

  it("keeps a recruiting skill as released when the user has a copy with its name", async () => {
    // Every account follows the released recruiting skills (11-26): an old copy never shadows one.
    const sourcingMap = BUILTIN_AGENT_SKILLS.find((skill) => skill.name === "Sourcing map")!;
    prisma._store.push(
      {
        id: "copy-1",
        ...owner,
        name: "sourcing map",
        description: "old",
        content: "old",
        source: "user",
      },
      {
        id: "copy-2",
        ...owner,
        name: "Review recruiting draft",
        description: "old",
        content: "old",
        source: "user",
      },
    );
    const records = await listAgentSkillRecords(prisma as never, owner);
    expect(records.find((row) => row.id === "builtin:Sourcing map")).toMatchObject({
      id: "builtin:Sourcing map",
      content: sourcingMap.content,
    });
    const specialist = skillsForAgent(records, { tools: [], skills: [] });
    expect(specialist.some((row) => skillAtLocation(row, "Sourcing map"))).toBe(false);
    expect(specialist.some((row) => skillAtLocation(row, "personal/copy-1/1"))).toBe(true);
    expect(specialist.some((row) => skillAtLocation(row, "personal/copy-1/2"))).toBe(false);
    expect(specialist).toHaveLength(2);
    expect((await skillFileFromTool(prisma as never, owner, at("Sourcing map")))?.content).toBe(
      sourcingMap.content,
    );
    expect(
      (await skillFileFromTool(prisma as never, owner, at("personal/copy-1/1")))?.content,
    ).toBe("old");
  });

  it("saves a personal workflow even under a retired product title", async () => {
    const created = await skillCreateFromTool(prisma as never, owner, {
      name: "Coordinate interview",
      description: "Old copy",
      body: "Steps",
    });
    expect(created).toMatchObject({ ok: true });
  });

  it("rejects oversized skill content", async () => {
    const body = "x".repeat(100_001);
    const created = await skillCreateFromTool(prisma as never, owner, {
      name: "Huge",
      description: "too big",
      body,
    });
    expect(created).toMatchObject({ error: expect.stringContaining("at most") });
  });

  it("rejects overlong skill names on structured create and rename", async () => {
    const longName = "N".repeat(81);
    expect(
      await skillCreateFromTool(prisma as never, owner, {
        name: longName,
        description: "ok description",
        body: "steps",
      }),
    ).toEqual({ error: "Skill name must be at most 80 characters." });

    await skillCreateFromTool(prisma as never, owner, {
      name: "Short",
      description: "ok description",
      body: "steps",
    });
    expect(
      await skillUpdateFromTool(prisma as never, owner, {
        name: "Short",
        newName: longName,
      }),
    ).toEqual({ error: "Skill name must be at most 80 characters." });
  });

  it("gives Kruit its own maintained skills in its account-wide conversation", async () => {
    const kruit = { name: "Main", spawnKey: "onboarding:first" };
    const groupId = "recruiting-global-1";
    const prisma = {
      ...makePrisma([
        { id: "own-1", spaceId: "space-1", userId: "user-1", name: "Mine", source: "user" },
      ]),
      thread: {
        findFirst: vi.fn(async () => ({ groupId, bot: kruit, activeRecruitingRole: null })),
      },
    };
    const records = await listAgentSkillRecords(prisma as never, {
      spaceId: "space-1",
      userId: "user-1",
      threadId: "kruit-thread",
    });
    const scope = recruitingAgentScope(kruit, groupId);
    expect(skillsForAgent(records, scope).map((skill) => skill.name)).toEqual(scope!.skills);
  });

  it("expands a routine that names a built-in skill into that skill at fire time", async () => {
    const records = await listAgentSkillRecords(makePrisma() as never, {
      spaceId: "space-1",
      userId: "user-1",
    });
    const prompt = expandRoutineSkills("/Work with data using code\nCount the roles.", records);
    // Pi's explicit invocation (formatSkillInvocation): the body without its frontmatter.
    expect(prompt).toMatch(
      /^<skill name="Work with data using code" location="skills\/Work with data using code\/SKILL.md">\n/,
    );
    expect(prompt).not.toContain("description:");
    expect(prompt).toMatch(/Count the roles\.$/);
  });
});
