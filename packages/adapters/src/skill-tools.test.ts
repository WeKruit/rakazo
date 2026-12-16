import { buildSkillMd, parseSkillMd, recruitingAgentScope } from "@rakazo/core";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  expandForcedSkill,
  expandRoutineSkills,
  formatAgentSkillsListing,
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
          store[index] = { ...store[index], ...data, updatedAt: new Date() };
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

  it("creates, reads and updates user skills", async () => {
    const created = await skillCreateFromTool(prisma as never, owner, {
      name: "Daily standup",
      description: "Prepare standup notes",
      body: "1. Summarize yesterday.\n2. List blockers.",
    });
    expect(created).toMatchObject({ ok: true, name: "Daily standup" });

    const read = await skillFileFromTool(prisma as never, owner, at("Daily standup"));
    expect(String(read?.content)).toContain("Summarize yesterday");

    const updated = await skillUpdateFromTool(prisma as never, owner, {
      name: "Daily standup",
      description: "Updated when-to-use",
    });
    expect(updated).toMatchObject({ ok: true, description: "Updated when-to-use" });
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
    const read = await skillFileFromTool(prisma as never, owner, at("Review PR"));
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
    expect(listing).toContain("<location>skills/Daily standup/SKILL.md</location>");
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
    const read = await skillFileFromTool(prisma as never, owner, "skills/Daily standup/SKILL.md");
    expect(read).toMatchObject({ path: "skills/Daily standup/SKILL.md" });
    expect(String(read?.content)).toContain("Summarize yesterday");
    expect(
      await skillFileFromTool(prisma as never, owner, "./skills/Daily standup/SKILL.md"),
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
      await skillCreateFromTool(prisma as never, owner, {
        name: "interrogate",
        description: "shadow the builtin",
        body: "steps",
      }),
    ).toEqual({ error: 'A skill named "Interrogate" already exists.' });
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
      expect.objectContaining({ id: "legacy-1", source: "user", readOnly: false }),
    ]);
    expect(
      String((await skillFileFromTool(prisma as never, owner, at("Interrogate")))?.content),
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
          botId: "bot-1",
          spaceId: owner.spaceId,
          status: "saved",
          name: "Pipeline report",
          goal: "Report",
          playbook,
        },
        {
          id: "t2",
          botId: "bot-2",
          spaceId: owner.spaceId,
          status: "saved",
          name: "Other bot",
          goal: "x",
          playbook,
        },
        {
          id: "t3",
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
    const read = await skillFileFromTool(prisma as never, reader, at("Pipeline report"));
    expect(parseSkillMd(String(read?.content))).toMatchObject({
      name: "Pipeline report",
      body: expect.stringContaining("2. Count new candidates"),
    });
    expect(await skillFileFromTool(prisma as never, owner, at("Pipeline report"))).toBeUndefined();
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
    expect(records.find((row) => row.name.toLowerCase() === "sourcing map")).toMatchObject({
      id: "builtin:Sourcing map",
      content: sourcingMap.content,
    });
    expect(records.some((row) => row.name === "Review recruiting draft")).toBe(false);
  });

  it("refuses a new skill named like a recruiting skill, which the catalog would hide", async () => {
    const created = await skillCreateFromTool(prisma as never, owner, {
      name: "Coordinate interview",
      description: "Old copy",
      body: "Steps",
    });
    expect(created).toMatchObject({ error: expect.stringContaining("built-in recruiting skill") });
    expect(prisma._store).toHaveLength(0);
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
