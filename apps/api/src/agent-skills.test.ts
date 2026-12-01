import { readFileSync } from "node:fs";
import { resolveSkillContent } from "@rakazo/adapters";
import type { Actor } from "@rakazo/contracts";
import { CreateAgentSkillInput, UpdateAgentSkillInput } from "@rakazo/contracts";
import { buildSkillMd, RECRUITING_DEFAULT_SKILLS } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import { describe, expect, it, vi } from "vitest";
import { createAgentSkillsService } from "./agent-skills.js";

const actor: Actor = {
  spaceId: "space-1",
  userId: "user-1",
  email: "user@rakazo.test",
  isDeploymentOwner: true,
};

describe("recruiter skill publication", () => {
  it("keeps an explicit role selection and supports changing access without rewriting the file", () => {
    const roleScope = { kind: "selected", roleIds: ["role-a"] };
    const input = { name: "Intake", description: "Review portfolio", roleScope, enabled: false };
    expect(CreateAgentSkillInput.parse(input)).toEqual(input);
    expect(UpdateAgentSkillInput.parse({ skillId: "mine", roleScope })).toEqual({
      skillId: "mine",
      roleScope,
    });
    expect(UpdateAgentSkillInput.safeParse({ skillId: "mine", enabled: false }).success).toBe(true);
    expect(
      CreateAgentSkillInput.safeParse({ ...input, roleScope: { kind: "selected", roleIds: [] } })
        .success,
    ).toBe(false);
  });
});
const productBuiltins = [
  ...RECRUITING_DEFAULT_SKILLS,
  { name: "Work with data using code" },
  { name: "Write or improve a skill" },
].map(({ name }) =>
  expect.objectContaining({ id: `builtin:${name}`, source: "builtin", readOnly: true }),
);

function savedSkill(name: string, source = "user") {
  return {
    id: "saved-1",
    spaceId: actor.spaceId,
    userId: actor.userId,
    name,
    description: "Saved review recipe",
    content: buildSkillMd({ name, description: "Saved review recipe", body: "Saved steps" }),
    source,
    enabled: true,
    roleIds: [] as string[],
    revision: 1,
    createdAt: new Date(0),
    updatedAt: new Date(0),
  };
}

function setup(rows: ReturnType<typeof savedSkill>[] = []) {
  type Where = { id?: string; spaceId: string; userId: string; source?: string };
  const matches = (row: ReturnType<typeof savedSkill>, where: Where) =>
    Object.entries(where).every(([key, value]) => row[key as keyof typeof row] === value);
  const agentSkill = {
    findMany: vi.fn(async ({ where }: { where: Where }) =>
      rows.filter((row) => matches(row, where)),
    ),
    findFirst: vi.fn(async ({ where }: { where: Where }) =>
      rows.find((row) => matches(row, where)),
    ),
    updateManyAndReturn: vi.fn(async ({ where, data }: { where: Where; data: object }) => {
      const row = rows.find((row) => matches(row, where));
      if (!row) return [];
      const revision = row.revision + 1;
      Object.assign(row, data, { revision });
      return [row];
    }),
    deleteMany: vi.fn(async ({ where }: { where: Where }) => {
      const index = rows.findIndex((row) => matches(row, where));
      if (index < 0) return { count: 0 };
      rows.splice(index, 1);
      return { count: 1 };
    }),
  };
  return {
    agentSkill,
    service: createAgentSkillsService({ agentSkill } as unknown as PrismaClient),
  };
}

describe("built-in skill precedence in the API", () => {
  it.each(RECRUITING_DEFAULT_SKILLS)(
    "serves the released $name skill even when the user has a copy with its name",
    async ({ name }) => {
      // Every account follows the released recruiting skills (maintainer decision 11-26).
      const { service } = setup([savedSkill(name)]);
      const catalog = await service.list(actor);
      expect(catalog.filter((skill) => skill.name === name)).toEqual([
        expect.objectContaining({ id: `builtin:${name}`, source: "builtin", readOnly: true }),
      ]);
      await expect(service.get(actor, { name })).resolves.toMatchObject({
        id: `builtin:${name}`,
      });
    },
  );
  it.each(["interrogate", " Interrogate "])(
    "keeps %j listed, readable and mutable",
    async (name) => {
      const { service } = setup([savedSkill(name)]);
      await expect(service.list(actor)).resolves.toEqual([
        ...productBuiltins,
        expect.objectContaining({ id: "saved-1", name, readOnly: false }),
      ]);
      await expect(service.listWithContent(actor)).resolves.toEqual([
        ...productBuiltins,
        expect.objectContaining({ id: "saved-1", content: expect.stringContaining("Saved steps") }),
      ]);
      await expect(service.get(actor, { name: " INTERROGATE " })).resolves.toMatchObject({
        id: "saved-1",
        source: "user",
      });
      await expect(service.get(actor, { skillId: "saved-1" })).resolves.toMatchObject({ name });
      await expect(
        service.update(actor, { skillId: "saved-1", description: "Updated recipe" }),
      ).resolves.toMatchObject({ name: name.trim(), description: "Updated recipe" });
      await expect(service.remove(actor, "saved-1")).resolves.toEqual({ ok: true });
      await expect(service.get(actor, { name: "Interrogate" })).resolves.toMatchObject({
        id: "builtin:Interrogate",
        readOnly: true,
      });
    },
  );

  it("preserves plugin precedence and read-only enforcement", async () => {
    const { service, agentSkill } = setup([savedSkill(" Interrogate ", "plugin")]);
    await expect(service.get(actor, { name: "interrogate" })).resolves.toMatchObject({
      id: "saved-1",
      source: "plugin",
      readOnly: true,
    });
    await expect(service.update(actor, { skillId: "saved-1", body: "Changed" })).rejects.toThrow(
      "read-only",
    );
    await expect(service.remove(actor, "saved-1")).rejects.toThrow("read-only");
    expect(agentSkill.updateManyAndReturn).not.toHaveBeenCalled();
    expect(agentSkill.deleteMany).not.toHaveBeenCalled();
  });

  it.each([{ spaceId: "other-space" }, { userId: "other-user" }])(
    "does not let foreign skills shadow the builtin: %j",
    async (foreignOwner) => {
      const { service } = setup([{ ...savedSkill(" Interrogate "), ...foreignOwner }]);
      await expect(service.get(actor, { name: "interrogate" })).resolves.toMatchObject({
        id: "builtin:Interrogate",
        readOnly: true,
      });
      await expect(service.list(actor)).resolves.toEqual([
        ...productBuiltins,
        expect.objectContaining({ id: "builtin:Interrogate" }),
      ]);
      await expect(service.get(actor, { skillId: "saved-1" })).rejects.toThrow();
    },
  );
});

it.each([
  { directory: "interview-materials", name: "Interview materials" },
  { directory: "post-interview", name: "Interview follow-through" },
])(
  "imports $directory through native skill validation and reads its full content back",
  async ({ directory, name }) => {
    const content = readFileSync(
      new URL(`../../../docs/wekruit/skills/${directory}/SKILL.md`, import.meta.url),
      "utf8",
    );
    const validated = resolveSkillContent({ content });
    expect(validated.name).toBe(name);
    const { service } = setup([savedSkill(validated.name)]);
    const saved = await service.update(actor, { skillId: "saved-1", content });
    expect(saved.content).toBe(validated.content);
    await expect(service.get(actor, { skillId: "saved-1" })).resolves.toMatchObject(validated);
    expect(resolveSkillContent({ content: saved.content })).toEqual(validated);
  },
);

describe("bounded agent skill catalog", () => {
  it("continues across builtins and 1000 saved skills without missing overridden names", async () => {
    const rows = Array.from({ length: 1000 }, (_, index) => ({
      ...savedSkill(index === 0 ? " Interrogate " : `Skill ${String(index).padStart(4, "0")}`),
      id: `saved-${index}`,
    }));
    const findMany = vi.fn(async ({ skip = 0, take }: { skip?: number; take?: number }) =>
      rows.slice(skip, take === undefined ? undefined : skip + take),
    );
    const query = vi.fn(async () => [{ name: "interrogate" }]);
    const service = createAgentSkillsService({
      agentSkill: { findMany },
      $queryRaw: query,
    } as unknown as PrismaClient);
    const expected = await service.list(actor);
    findMany.mockClear();
    const gathered = [];
    for (let offset = 0; ; offset += 200) {
      const page = await service.list(actor, offset);
      expect(page.length).toBeLessThanOrEqual(200);
      gathered.push(...page);
      if (page.length < 200) break;
    }
    expect(gathered).toEqual(expected);
    expect(gathered.filter((entry) => entry.id.startsWith("saved-"))).toHaveLength(1000);
    for (const [args] of findMany.mock.calls) expect(args.take).toBeLessThanOrEqual(200);
    expect(query).toHaveBeenCalled();
    expect(await service.list(actor, expected.length + 200)).toEqual([]);
  });
});
