import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { buildSkillMd, parseSkillMd } from "./agent-skill.js";
import {
  creditEstimateNote,
  KRUIT_WATCH_SKILL_NAME,
  literalEmailReady,
  PRODUCT_MAP_SKILL_NAME,
  RECRUITING_ACCOUNT_WIDE_INSTRUCTIONS,
  RECRUITING_DEFAULT_BOTS,
  RECRUITING_DEFAULT_SKILLS,
  RECRUITING_SHARED_INSTRUCTIONS,
  recruiterService,
  recruitingAgentScope,
  screenLanguage,
  unfilledPlaceholder,
} from "./recruiting-defaults.js";
import { namesSupplier } from "./vendor-names.js";

describe("maintained recruiting defaults", () => {
  it("keeps role execution and product defaults out of recruiter instructions", () => {
    const intake = readFileSync(
      join(import.meta.dirname, "../../agent/skills/start-a-role-and-show-the-first-ten/SKILL.md"),
      "utf8",
    );
    expect(intake).not.toContain("standing must-have");
    expect(intake).toContain("product default");
    expect(RECRUITING_SHARED_INSTRUCTIONS).not.toContain("Show an initial sample");
    expect(RECRUITING_ACCOUNT_WIDE_INSTRUCTIONS).toContain("assignmentDispatched");
  });

  it("delivers the same approved skills in the distributable harness plugin", () => {
    const directory = new URL(
      "../../../docs/wekruit/handoff-2026-11-30/bakeoff/bundle/plugin/skills/",
      import.meta.url,
    );
    const packed = readdirSync(directory, { withFileTypes: true })
      .filter((file) => file.isDirectory())
      .map((file) => {
        const skill = parseSkillMd(
          readFileSync(new URL(file.name + "/SKILL.md", directory), "utf8"),
        );
        if ("error" in skill) throw new Error(skill.error);
        expect(skill.name).toBe(file.name);
        return [skill.description, skill.body.trimEnd()];
      });
    expect(packed).toHaveLength(RECRUITING_DEFAULT_SKILLS.length);
    expect(packed).toEqual(
      expect.arrayContaining(RECRUITING_DEFAULT_SKILLS.map((s) => [s.description, s.body])),
    );
  });
  it("keeps a transient watch failure quiet and discloses incomplete checks on direct requests", () => {
    const watch = RECRUITING_DEFAULT_SKILLS.find((skill) => skill.name === KRUIT_WATCH_SKILL_NAME);
    expect(watch?.body).toContain("transient read failure");
    expect(watch?.body).toContain("NO_RESPONSE");
    expect(watch?.body).toContain("When asked directly");
  });

  it("loads the same shared instructions in the harness role bundle", () => {
    const roleBundle = readFileSync(
      new URL("../../../docs/wekruit/handoff-2026-11-30/bakeoff/bundle/CLAUDE.md", import.meta.url),
      "utf8",
    );
    expect(roleBundle.startsWith(RECRUITING_SHARED_INSTRUCTIONS + "\n\n")).toBe(true);
  });
  it("ships the approved English sections in the identity, catalog and on-demand body slots", () => {
    const approved = readFileSync(
      new URL(
        "../../../docs/wekruit/handoff-2026-11-30/bakeoff/recruiting-instructions-proposed.md",
        import.meta.url,
      ),
      "utf8",
    );
    const english = [...approved.matchAll(/^\*\*模型原文\*\*\n\n((?:>[^\n]*\n)+)/gm)].map(
      ([, block]) =>
        block!
          .trimEnd()
          .split("\n")
          .map((line) => line.slice(line.startsWith("> ") ? 2 : 1))
          .join("\n"),
    );
    expect(english).toHaveLength(19);
    expect([
      RECRUITING_SHARED_INSTRUCTIONS,
      RECRUITING_ACCOUNT_WIDE_INSTRUCTIONS,
      ...RECRUITING_DEFAULT_BOTS.map((bot) => bot.instructions),
      ...RECRUITING_DEFAULT_SKILLS.map((skill) => [skill.description, skill.body].join("\n\n")),
    ]).toEqual(english);
  });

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

  it("seeds each recruiting skill as a SKILL.md with the same text", () => {
    const root = join(import.meta.dirname, "../../agent/skills");
    const slugs = readdirSync(root);
    expect(slugs).toHaveLength(RECRUITING_DEFAULT_SKILLS.length);
    for (const skill of RECRUITING_DEFAULT_SKILLS) {
      const slug = skill.name
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-|-$/g, "");
      const parsed = parseSkillMd(readFileSync(join(root, slug, "SKILL.md"), "utf8"));
      expect(parsed).toMatchObject({
        name: skill.name,
        description: skill.description,
        body: skill.body.replace(/^\n/, ""),
      });
      expect(readFileSync(join(root, slug, "SKILL.md"), "utf8")).toBe(buildSkillMd(skill));
    }
  });

  it("uses the recorded mailbox route and reports only meaningful background outcomes", () => {
    const text = [
      RECRUITING_SHARED_INSTRUCTIONS,
      RECRUITING_ACCOUNT_WIDE_INSTRUCTIONS,
      ...RECRUITING_DEFAULT_SKILLS.map((skill) => skill.body),
    ].join("\n");
    expect(text).toContain("sourceRead: Gmail get_message, or get_email for outreach mail");
    expect(text).not.toContain("No sending address (the product had none left");
    expect(text).not.toContain("with nothing new for the recruiter, the whole reply is exactly NO_RESPONSE");
    expect(text).toContain("check the original job before another lookup");
    expect(text).toContain("Report a missing address only after a confirmed miss");
    expect(text).toContain("Read the requested page, counts and filters from the tools");
    expect(text).toContain("A handoff only confirms delivery of the request");
    expect(text).toContain("The role card already acknowledges creation");
    expect(RECRUITING_ACCOUNT_WIDE_INSTRUCTIONS).toContain("Briefs, notes and searches need their own receipts");
    expect(RECRUITING_ACCOUNT_WIDE_INSTRUCTIONS).toContain("only what changed since your last update");
    expect(RECRUITING_SHARED_INSTRUCTIONS).toContain("Keep internal handoffs private");
    expect(RECRUITING_SHARED_INSTRUCTIONS).toContain("Verify who has access before claiming exclusivity");
    expect(RECRUITING_SHARED_INSTRUCTIONS).toContain("Ask only for a decision needed now");
    expect(RECRUITING_DEFAULT_BOTS.find(bot => bot.key === "main")?.instructions)
      .toContain("Keep the role chat about this role alone");
    expect(RECRUITING_DEFAULT_BOTS.find(bot => bot.key === "main")?.instructions)
      .toContain("updates to results you already reported");
    expect(RECRUITING_DEFAULT_BOTS.find(bot => bot.key === "main")?.instructions)
      .toContain("A missing sibling role in your view says nothing about its status");
    // 12-20 liveAM: a first delegated note was filed as a brief field instead of role memory.
    expect(RECRUITING_DEFAULT_BOTS.find(bot => bot.key === "main")?.instructions)
      .not.toContain("first assignment in an empty role");
    expect(text).not.toContain("Briefly acknowledge successful routing");
    expect(RECRUITING_SHARED_INSTRUCTIONS).toContain("A preview is read-only");
    expect(RECRUITING_SHARED_INSTRUCTIONS).toContain("If asked to wait, end your reply after a brief acknowledgment");
    expect(RECRUITING_SHARED_INSTRUCTIONS).toContain("Skip details already shown on a card");
    expect(RECRUITING_SHARED_INSTRUCTIONS).toContain("preserve line breaks");
    expect(RECRUITING_SHARED_INSTRUCTIONS).toContain("Screenshots establish only what was visible then");
    expect(RECRUITING_SHARED_INSTRUCTIONS).toContain("An unshown status is unknown");
    expect(RECRUITING_SHARED_INSTRUCTIONS).toContain("including visible wraps");
    expect(RECRUITING_SHARED_INSTRUCTIONS).toContain("Keep supplied body text intact");
    expect(text).toContain("Report new job results, send receipts and mailbox readiness");
  });

  it("keeps supplier names out of the public agent and skill descriptions", () => {
    const texts = [
      ...RECRUITING_DEFAULT_BOTS.map((bot) => bot.description),
      ...RECRUITING_DEFAULT_SKILLS.map((skill) => skill.description),
    ];
    expect(texts.filter(namesSupplier)).toEqual([]);
  });
});

describe("unfilledPlaceholder", () => {
  it("accepts ordinary brackets but rejects unconverted editor fields on every route", () => {
    for (const field of ["[First name]", "[Last name]", "[Company]"]) {
      expect(unfilledPlaceholder("Hi " + field)).toBe(field);
      expect(literalEmailReady("Hi " + field)).toBe(false);
    }
    expect(literalEmailReady("[Test] [Remote] Schedule [1]")).toBe(true);
  });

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
  it("reads the locale of product controls independently of a chat reply", () => {
    expect(screenLanguage("zh-CN")).toBe("zh");
    expect(screenLanguage("ko")).toBe("en");
    expect(screenLanguage(undefined)).toBeUndefined();
  });
});

describe("recruitingAgentScope", () => {
  const key = (name: string) => ({ spawnKey: `recruiting:user-1:${name}` });

  it("gives the account-wide conversation reads, account memory and the hand-off to a role only", () => {
    const kruit = recruitingAgentScope(key("main"), "recruiting-global-abc");
    // Writing and execution belong to the destination role. Kruit tracks and reports.
    expect(kruit?.skills).toEqual([PRODUCT_MAP_SKILL_NAME, KRUIT_WATCH_SKILL_NAME]);
    expect(kruit?.tools).toContain("recruiting_account_spending");
    // Staging-quick memory check, 11-29: a standing preference told here had no tool to be saved.
    expect(kruit?.tools).toEqual(expect.arrayContaining(["delegate_work", "memory", "request_connection"]));
    // Staging 12-15: a pasted careers page got "I can't open web pages"; it reads links as it reads files.
    expect(kruit?.tools).toEqual(expect.arrayContaining(["artifact_read", "web_fetch"]));
    // Stage 12-16: with reminders here Kruit set reminders and stars itself and also forwarded
    // them, so the role set them again; role actions are the role's (user card 12-15 00:42).
    for (const work of [
      "recruiting_feedback",
      "recruiting_role",
      "recruiting_reminders",
      "recruiting_notes",
      "stop_work",
      "web_search",
      "shell",
      "write_file",
    ])
      expect(kruit?.tools).not.toContain(work);
  });

  it("gives each role agent its own list, and every listed skill exists", () => {
    const skills = new Set(RECRUITING_DEFAULT_SKILLS.map((skill) => skill.name));
    for (const bot of RECRUITING_DEFAULT_BOTS) {
      const scope = recruitingAgentScope(key(bot.key), "role-group");
      expect(scope).toBe(bot);
      expect(scope?.tools.includes("recruiting_account_spending")).toBe(bot.key === "main");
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

  // User 12-19 17:15: the agent solves a request with the tools it has; writing a file in its own
  // folder is one of them. A shell and computer site access stay out.
  it("offers no recruiting agent a shell or computer site access", () => {
    for (const bot of RECRUITING_DEFAULT_BOTS)
      for (const developer of ["shell", "allow_computer_site"])
        expect(recruitingAgentScope(key(bot.key), "role-group")?.tools).not.toContain(developer);
  });
});

describe("recruiterService", () => {
  it("keeps the recruiter's calendar and platform services, not other apps", () => {
    const at = (endpoint: string, slug = "app") => recruiterService({ slug, name: slug, endpoint });
    // Email goes only through the platform's sending service (12-07); a stored Gmail row is unused.
    expect(at("https://gmailmcp.googleapis.com/mcp/v1/")).toBe(false);
    expect(at("https://calendarmcp.googleapis.com/mcp/v1")).toBe(true);
    expect(at("https://mcp.exa.ai/mcp?tools=web_search_exa")).toBe(true);
    expect(at("https://records.example.test/mcp", "recruiting-crm")).toBe(true);
    expect(at("https://mcp.notion.com/mcp")).toBe(false);
  });
});
