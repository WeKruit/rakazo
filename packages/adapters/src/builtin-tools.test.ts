import {
  ArchiveMailMaterialInput,
  DisabledBuiltinToolsSchema,
  disabledBuiltinToolSet,
  RecruitingCandidatesToolInputSchema,
  RecruitingCrmImportInputSchema,
  RecruitingCrmTargetToolInputSchema,
  RecruitingShortlistAgentInputSchema,
} from "@rakazo/contracts";
import {
  RECRUITING_ACCOUNT_WIDE_INSTRUCTIONS,
  RECRUITING_DEFAULT_BOTS,
  RECRUITING_DEFAULT_SKILLS,
  RECRUITING_DISABLED_BUILTIN_TOOLS,
  recruitingAgentScope,
} from "@rakazo/core";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { selectBuiltinToolsForRun } from "@rakazo/agent/runtime/session-tools";
import { builtinAgentTools } from "@rakazo/agent/tools/registry";
import { normalizeOpenAiToolParameters } from "./openai-tool-parameters.js";

describe("native recruiting approval tool", () => {
  it("gives an actionable correction for an email transport passed as a candidate contact channel", () => {
    const original = {
      operation: "archive_material", category: "sharing_permission", sourceId: "connected-mailbox",
      providerMessageId: "original-message", ownerEmail: "person@example.test",
      source: { kind: "text", text: "Please keep my work private for this role." },
      sharing: { decision: "withdraw", target: { category: "portfolio" } },
    };
    expect(() => ArchiveMailMaterialInput.parse({ ...original, channel: "email" })).toThrow("Omit channel, address and preferredContact");
    expect(ArchiveMailMaterialInput.parse(original).sharing?.decision).toBe("withdraw");
  });

  it("offers scoped saved candidate reads as a disableable read-only tool", () => {
    const tool = builtinAgentTools.find((entry) => entry.name === "recruiting_candidates");
    expect(tool).toBeDefined();
    expect(tool?.readOnly).toBe(true);
    expect(tool?.inputSchema).toEqual(
      z.toJSONSchema(RecruitingCandidatesToolInputSchema, { io: "input" }),
    );
    expect(DisabledBuiltinToolsSchema.parse(["recruiting_candidates"])).toEqual([
      "recruiting_candidates",
    ]);
  });

  it("uses the shared CRM contracts and honors native tool disable settings", () => {
    const contracts = [
      ["recruiting_crm_target", RecruitingCrmTargetToolInputSchema],
      ["recruiting_crm_import", RecruitingCrmImportInputSchema],
      ["recruiting_shortlist", RecruitingShortlistAgentInputSchema],
    ] as const;
    const names = contracts.map(([name]) => name);
    expect(DisabledBuiltinToolsSchema.parse(names)).toEqual(names);
    expect([...disabledBuiltinToolSet(names)]).toEqual(names);
    for (const [name, schema] of contracts) {
      const tool = builtinAgentTools.find((entry) => entry.name === name);
      expect(tool?.inputSchema).toEqual(z.toJSONSchema(schema, { io: "input" }));
      expect(tool?.readOnly).not.toBe(true);
    }
  });

  it("keeps history search to the caller's own conversations", () => {
    const search = builtinAgentTools.find((entry) => entry.name === "search_history")!;
    expect(
      (search.inputSchema.properties as Record<string, { enum?: string[] }>).scope?.enum,
    ).toEqual(["conversation", "mine"]);
    expect(search.description).toContain("never other people's");
  });
});

describe("recruiting tool budget", () => {
  // Every Kruit call carries these definitions: 40 tools, about 7.7 times its instructions on 11-16.
  // Workloop pins its prompt the same way (TestPrompt_FitsTheBudget). Lower it, never raise it:
  // move procedure into skills and rarely used tools behind tool search instead. Raised once on
  // 11-20 by the user's decision to give the base agent back skills, sub-agents and the scratchpad.
  it.each(RECRUITING_DEFAULT_BOTS)(
    "keeps the built-in tools a $name turn always carries within budget",
    (bot) => {
      const tools = selectBuiltinToolsForRun({
        graphicalToolsAllowed: false,
        groupId: "role-group",
        trigger: "user",
        messagingChannelRun: false,
        historyRetrievalEnabled: true,
        disabledBuiltinTools: RECRUITING_DISABLED_BUILTIN_TOOLS,
        allowedBuiltinTools: bot.tools,
      });
      const chars = tools.reduce(
        (total, tool) =>
          total +
          (tool.description?.length ?? 0) +
          JSON.stringify(normalizeOpenAiToolParameters(tool.inputSchema)).length,
        0,
      );
      // +100 (11-21): grades accept a degree given as an object instead of refusing the save.
      // +300 (12-05): a purpose-limited contact is filed with its limit, and a disposition lists
      // the categories its original supplied so the server can refuse an unfiled one.
      // +240 (12-05): the material category defines a contact, including a single-use one, and a
      // disposition's supplied categories exclude what only reached a calendar or draft.
      // +130 (12-10): the people list filters by state, shown in chat and counted (one people query).
      // +150 (12-11): a requirement carries confirmationRequired, the recruiter's count rule (user card).
      // +110 (12-13): standing_choices lists routines and preferences beside send choices, one
      // read, and the memory tool names the role's own preferences file, loaded every run.
      // +180 (12-13): a contact carries its exact address, so a purpose-limited one is kept out of
      // text sent to others (material-sharing.ts).
      // +460 (12-13): recruiting_candidates open_page posts a card that opens a role at one of
      // its pages, so the agent can take the recruiter there instead of describing it.
      // +570 (12-15): recruiting_export_people posts people as a CSV file in chat, the Contacts
      // page's Export (UI-chat parity, user 12-14); an export flag on contacts went unused 3 of 3.
      // +440 (12-15): recruiting_feedback target interview saves an interview's outcome, round,
      // feedback and next step, the Interview page's same write (user 12-15: track every round).
      // +1,000 (12-15): recruiting_reminders star / starred / log_contact / contact_log, the
      // profile's star and "Log a contact" writes (UI-chat parity; user chose the PM's full set).
      // +400 (12-15): a reminder says whose promise it is (party) and recruiting_export_people
      // forClient posts the client hand-off file, the role table's Export for client.
      // +520 (12-15): recruiting_reminders sets "remind me if no reply" on an email thread and
      // reads the Today list, the same write and read as the Emails page and Home (PM review 12-15).
      // +330 (12-16): ask_user suggestedReply predicts the recruiter's likely answer so a single
      // choice card fills with Tab, Space or a tap (#2466, user's stage request 12-16).
      // +100 (12-16): recruiting_candidates today gives Kruit the Today list read back (#2471 took
      // it with the reminder writes) for its weekday watch (user card 12-16: watch on by default).
      // +520 (12-18): recruiting_reminders mark_handled / clear_failed_send, the Today list's
      // Mark handled and dismiss writes (UI-chat parity K14, agent-parity.ts).
      // +320 (12-18): schedule_update runNow, the routines page's Run now (UI-chat parity K14),
      // with room for #2571's reply_options (+105 on the merged tree).
      // +800 (12-18): recruiting_role client reads and saves the role's client company context,
      // the Company context page's same write (user 12-18: one interface for page and agent).
      // +80 (12-19): recruiting_role client company files the role under its client by name, the
      // role menu's Client write (user 12-19: every role grouped under its company).
      // +220 (12-19): recruiting_role client missing tells the team what emails need about the
      // company that no record or web search gave (user 12-18/12-19: search first, then flag).
      // +140 (12-19): recruiting_role says how a must-have the recruiter stressed is cited; one
      // without it is saved as preferred (user 12-19: only stressed requirements exclude people).
      // +3,600 (12-19): write_file, render_view and render_plot for the role agent (user 12-19
      // 17:15: it solves a request with the tools it has, no fixed path per operation).
      // +20 (12-19): role_open says an ambiguous role is acted on in the most likely one (no blocks).
      // +210 (12-19): memory everyRoleQuote: account memory keeps only what the recruiter said
      // applies to all roles (stage 12-19: one role's job post reached every role).
      expect(chars).toBeLessThanOrEqual(107_690);
    },
  );
});

describe("recruiting agents' own tool lists", () => {
  const builtinNames = new Set(builtinAgentTools.map((tool) => tool.name));
  const scopes = [
    ...RECRUITING_DEFAULT_BOTS.map((bot) => ({ bot, groupId: "role-group" })),
    { bot: RECRUITING_DEFAULT_BOTS[0], groupId: "recruiting-global-abc" },
  ].map(({ bot, groupId }) => ({
    label: `${bot.name} in ${groupId}`,
    bot,
    scope: recruitingAgentScope({ spawnKey: `recruiting:u:${bot.key}` }, groupId)!,
  }));

  it.each(scopes)("$label lists only real built-in tools", ({ scope }) => {
    for (const name of scope.tools) expect(builtinNames, name).toContain(name);
  });

  // A skill or instruction that names a tool its agent is not offered sends the model looking
  // for it: each listed skill's builtin tools are in that agent's own list.
  it.each(scopes)(
    "$label is offered every built-in tool its instructions and skills name",
    ({ bot, scope, label }) => {
      const text = [
        label.includes("global") ? RECRUITING_ACCOUNT_WIDE_INSTRUCTIONS : bot.instructions,
        ...RECRUITING_DEFAULT_SKILLS.filter((skill) => scope.skills.includes(skill.name)).map(
          (skill) => skill.body,
        ),
      ].join("\n");
      for (const name of builtinNames)
        if (new RegExp(`\\b${name}\\b`).test(text)) expect(scope.tools, name).toContain(name);
    },
  );
});

describe("tool operations stay reachable", () => {
  // The agent picks an operation from the tool's description; one the description leaves out is
  // a capability it no longer sees (stage 12-20: a shortened recruiting_research description
  // dropped save_contact, so a person named by email could no longer be added to a role).
  const operations = (schema: unknown, out = new Set<string>()): Set<string> => {
    if (!schema || typeof schema !== "object") return out;
    const node = schema as Record<string, unknown>;
    const op = (node.properties as Record<string, { const?: string; enum?: string[] }> | undefined)?.operation;
    if (op?.const) out.add(op.const);
    for (const value of op?.enum ?? []) out.add(value);
    for (const key of ["anyOf", "oneOf", "allOf"])
      for (const part of (node[key] as unknown[] | undefined) ?? []) operations(part, out);
    return out;
  };
  it("names every operation a built-in tool accepts in its description", () => {
    const missing = builtinAgentTools.flatMap((tool) =>
      [...operations(tool.inputSchema)]
        .filter((op) => !new RegExp(`\\b${op}\\b`, "i").test(tool.description))
        .map((op) => `${tool.name}.${op}`),
    );
    expect(missing).toEqual([]);
  });
});
