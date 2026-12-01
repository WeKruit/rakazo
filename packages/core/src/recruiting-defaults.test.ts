import { describe, expect, it } from "vitest";
import {
  creditEstimateNote,
  literalEmailReady,
  RECRUITER_LANGUAGE,
  RECRUITING_ACCOUNT_WIDE_INSTRUCTIONS,
  RECRUITING_DEFAULT_BOTS,
  RECRUITING_DEFAULT_SKILLS,
  recruiterService,
  recruitingAgentScope,
  screenLanguage,
  screenNote,
  unfilledPlaceholder,
} from "./recruiting-defaults.js";
import { namesSupplier } from "./vendor-names.js";

describe("maintained recruiting defaults", () => {
  // Same budget Workloop uses: a longer prompt dilutes every rule in it. Shorten before adding.
  it.each(RECRUITING_DEFAULT_BOTS)("$name instructions stay within 12,000 characters", (bot) => {
    expect(bot.instructions.length).toBeLessThanOrEqual(12_000);
  });

  it.each(RECRUITING_DEFAULT_SKILLS)("$name skill stays within 8,000 characters", (skill) => {
    expect(skill.body.length).toBeLessThanOrEqual(8_000);
  });

  // Agent Skills' description limit, which Pi's loader enforces (pi-agent-core harness/skills.js).
  it.each(RECRUITING_DEFAULT_SKILLS)("$name description fits the skill listing", (skill) => {
    expect(skill.description.length).toBeLessThanOrEqual(1024);
  });

  // P8/P13: the model never reads a supplier's brand, so it never repeats one (plan step 14e).
  it("names no supplier in any instruction or skill the agents read", () => {
    const texts = [
      RECRUITER_LANGUAGE,
      RECRUITING_ACCOUNT_WIDE_INSTRUCTIONS,
      ...RECRUITING_DEFAULT_BOTS.flatMap((bot) => [bot.instructions, bot.description ?? ""]),
      ...RECRUITING_DEFAULT_SKILLS.flatMap((skill) => [skill.description, skill.body]),
    ];
    expect(texts.filter(namesSupplier)).toEqual([]);
  });
});

describe("unfilledPlaceholder", () => {
  it("only lets a provider expand fields on a campaign template", () => {
    expect(unfilledPlaceholder("Hi {{firstName}}")).toBeUndefined();
    expect(literalEmailReady("Hi {{firstName}}")).toBe(false);
    expect(literalEmailReady("Hi {{unknownField}}")).toBe(false);
    expect(literalEmailReady("Hi Riley")).toBe(true);
  });

  it("finds a merge field the sending account does not fill", () => {
    expect(unfilledPlaceholder("Hi {{firstName}},\n\nA role.")).toBeUndefined();
    expect(unfilledPlaceholder("Hi {{ first_name }} at {{companyName}}.")).toBeUndefined();
    // A merge field nobody fills goes out as written, in any language.
    expect(unfilledPlaceholder("{{회사명}}에서 진행 중인 역할")).toBe("{{회사명}}");
    expect(unfilledPlaceholder("Join {{Company}} in Seoul.")).toBe("{{Company}}");
  });
});

describe("creditEstimateNote", () => {
  it("tells the agent the balance and what each step usually costs", () => {
    const note = creditEstimateNote(9876.4);
    expect(note).toContain("9,876 left");
    expect(note).toContain("150 people about 600 to 1,000");
  });
});

describe("screenLanguage", () => {
  // Staging 11-14: a Chinese chat was told "Sequence" while the screen showed 邮件序列; the
  // screen's own locale decides the menu names, and only the Chinese catalog translates them.
  it("names the menu in the screen's language", () => {
    expect(screenLanguage("zh-CN")).toBe("zh");
    expect(screenLanguage("ko")).toBe("en");
    expect(screenLanguage(undefined)).toBeUndefined();
    expect(screenNote("en")).not.toContain("邮件序列");
    expect(screenNote("zh")).toContain("邮件序列");
  });
});

describe("recruitingAgentScope", () => {
  const key = (name: string) => ({ spawnKey: `recruiting:user-1:${name}` });

  it("gives the account-wide conversation reads, account memory and the hand-off to a role only", () => {
    const kruit = recruitingAgentScope(key("main"), "recruiting-global-abc");
    // Staging handoff3: "Write an email or template" listed there had Kruit draft in the main chat.
    expect(kruit?.skills).toEqual([]);
    // Staging-quick memory check, 11-29: a standing preference told here had no tool to be saved.
    expect(kruit?.tools).toEqual(expect.arrayContaining(["delegate_work", "memory"]));
    for (const work of ["recruiting_feedback", "recruiting_role", "shell", "write_file"])
      expect(kruit?.tools).not.toContain(work);
  });

  it("gives each role agent its own list, and every listed skill exists", () => {
    const skills = new Set(RECRUITING_DEFAULT_SKILLS.map((skill) => skill.name));
    for (const bot of RECRUITING_DEFAULT_BOTS) {
      const scope = recruitingAgentScope(key(bot.key), "role-group");
      expect(scope).toBe(bot);
      for (const name of scope?.skills ?? []) expect(skills, name).toContain(name);
    }
    expect(recruitingAgentScope(key("scheduling"), "role-group")?.tools).not.toContain(
      "recruiting_research",
    );
    expect(recruitingAgentScope(key("reviewer"), "role-group")?.tools).toContain("ask_user");
    expect(
      recruitingAgentScope({ name: "Helper", spawnKey: null }, null, { deploymentOwner: true }),
    ).toBeUndefined();
  });

  // Appendix 20 §0.3: a bot a recruiter made on mobile had every builtin tool (delete_bot, shell).
  it("gives any other bot outside the deployment owner's account only the recruiting base", () => {
    const helper = recruitingAgentScope({ name: "Helper", spawnKey: null }, null);
    expect(helper?.tools).toContain("ask_user");
    for (const developer of [
      "shell",
      "write_file",
      "allow_computer_site",
      "delete_bot",
      "add_mcp_server",
    ])
      expect(helper?.tools).not.toContain(developer);
    expect(helper?.skills).not.toContain("Work with data using code");
    expect(helper?.skills).not.toContain("Write or improve a skill");
  });

  it("offers no recruiting agent a shell, file writing or computer site access", () => {
    for (const bot of RECRUITING_DEFAULT_BOTS)
      for (const developer of ["shell", "write_file", "allow_computer_site"])
        expect(recruitingAgentScope(key(bot.key), "role-group")?.tools).not.toContain(developer);
  });
});

describe("recruiterService", () => {
  it("keeps the recruiter's mailbox, calendar and platform services, not other apps", () => {
    const at = (endpoint: string, slug = "app") => recruiterService({ slug, name: slug, endpoint });
    expect(at("https://gmailmcp.googleapis.com/mcp/v1/")).toBe(true);
    expect(at("https://calendarmcp.googleapis.com/mcp/v1")).toBe(true);
    expect(at("https://mcp.exa.ai/mcp?tools=web_search_exa")).toBe(true);
    expect(at("https://records.example.test/mcp", "recruiting-crm")).toBe(true);
    expect(at("https://mcp.notion.com/mcp")).toBe(false);
  });
});
