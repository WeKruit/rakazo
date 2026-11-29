import { describe, expect, it } from "vitest";
import {
  type ActionApprovalRule,
  applyJudgeDecision,
  blockedToolEffect,
  boundDirectApprovalDetails,
  boundDirectApprovalRequest,
  catalogApprovalDetails,
  catalogApprovalRequest,
  connectorKindFromToolName,
  connectorToolRequiresApproval,
  EXTERNAL_TEXT_TRIGGER_REFUSAL,
  externalTextTriggerToolRefusal,
  INSTANTLY_MCP_ENDPOINT,
  internalMcpWriteEndpoint,
  isApprovalAskBlock,
  isSecretAskBlock,
  planActionGate,
  recruiterAskedToOpenRole,
  resolveActionApproval,
  resolveActionApprovalDetail,
  toolReadsExternalText,
  toolRequiresApproval,
  toolRequiresExplicitApproval,
  UNATTENDED_MEMORY_WRITE_REFUSAL,
  unattendedMemoryWrite,
  unattendedTriggerToolRequiresApproval,
  withoutHiddenTools,
} from "./action-approval.js";

describe("internalMcpWriteEndpoint", () => {
  it("confirms every send from the recruiter's own Gmail once, with no standing allowance", () => {
    const gmail = "https://gmailmcp.googleapis.com/mcp/v1";
    for (const toolName of ["send_message", "reply", "forward"]) {
      const route = { connectorId: "mcp", toolName };
      expect(toolRequiresExplicitApproval(toolName, route, {}, gmail)).toBe(true);
      expect(toolRequiresExplicitApproval(toolName, route, {}, "https://mcp.example.test")).toBe(
        false,
      );
    }
    expect(
      toolRequiresExplicitApproval(
        "create_draft",
        { connectorId: "mcp", toolName: "create_draft" },
        {},
        gmail,
      ),
    ).toBe(false);
  });
  // Staging 11-29 08:56: a question about where candidates come from opened a role, because the
  // model filled the reason field itself. The recruiter's own tap on the card now opens it.
  it("asks the recruiter before delegate_work opens a new role, and not for an open role", () => {
    expect(toolRequiresExplicitApproval("delegate_work", undefined, { new_role: "PM" })).toBe(true);
    expect(toolRequiresExplicitApproval("delegate_work", undefined, { new_role: " " })).toBe(false);
    expect(toolRequiresExplicitApproval("delegate_work", undefined, { role_id: "r1" })).toBe(false);
  });
  // Gate fb8f2385, template-then-send: the recruiter typed 开岗位 under the open-role card and was
  // shown the card again. Their typed answer opens it when the agent quotes it from their message.
  it("takes a typed answer to the open-role card only when the quote is the recruiter's", () => {
    const args = { new_role: "Staff Backend Engineer", recruiter_asked: "开 岗位" };
    expect(recruiterAskedToOpenRole(args, "好，开\n岗位吧")).toBe(true);
    expect(recruiterAskedToOpenRole(args, "先不用")).toBe(false);
    expect(recruiterAskedToOpenRole(args, undefined)).toBe(false);
    expect(recruiterAskedToOpenRole({ ...args, recruiter_asked: " " }, "开岗位")).toBe(false);
    expect(recruiterAskedToOpenRole({ recruiter_asked: "开岗位" }, "开岗位")).toBe(false);
  });
  it("requires explicit confirmation only for sender creation and selection", () => {
    const route = { connectorId: "mcp", toolName: "native_instantly_ensure_sender" };
    for (const operation of ["read", "propose"])
      expect(toolRequiresExplicitApproval("renamed", route, { operation })).toBe(false);
    for (const operation of ["confirm", "select"])
      expect(toolRequiresExplicitApproval("renamed", route, { operation })).toBe(true);
  });
  it("treats Instantly writes that never send as internal, and keeps activation confirmed", () => {
    for (const name of [
      "native_instantly_create_campaign",
      "native_instantly_create_role_draft",
      "native_instantly_update_role_draft",
      "native_instantly_clone_role_draft",
      "native_instantly_ensure_role_campaign",
      "native_instantly_add_leads",
      "native_instantly_add_shortlist_leads",
      "native_instantly_update_lead_interest",
      "native_instantly_pause_campaign",
    ])
      expect(internalMcpWriteEndpoint(name)).toBe(INSTANTLY_MCP_ENDPOINT);
    expect(internalMcpWriteEndpoint("native_instantly_activate_campaign")).toBeUndefined();
    expect(
      toolRequiresExplicitApproval("activate", {
        connectorId: "mcp",
        toolName: "native_instantly_activate_campaign",
      }),
    ).toBe(true);
    expect(internalMcpWriteEndpoint("native_instantly_reply_to_email")).toBeUndefined();
    expect(
      toolRequiresExplicitApproval("reply", {
        connectorId: "mcp",
        toolName: "native_instantly_reply_to_email",
      }),
    ).toBe(true);
  });
});

describe("toolRequiresApproval", () => {
  it("keeps native internal CRM storage outside mandatory human approval", () => {
    expect(toolRequiresExplicitApproval("recruiting_crm_bind")).toBe(false);
    expect(toolRequiresApproval("recruiting_crm_bind", false)).toBe(false);
    expect(toolRequiresExplicitApproval("recruiting_crm_target")).toBe(false);
    expect(toolRequiresApproval("recruiting_crm_target", false)).toBe(false);
  });

  it("does not make CRM storage a mandatory one-time human decision", () => {
    expect(
      toolRequiresExplicitApproval("renamed_import", {
        connectorId: "mcp",
        toolName: "crm_import_candidate",
      }),
    ).toBe(false);
    expect(toolRequiresExplicitApproval("mcp__crm__crm_import_candidate")).toBe(false);
    expect(
      toolRequiresExplicitApproval("renamed_import", {
        connectorId: "demo",
        toolName: "crm_import_candidate",
      }),
    ).toBe(false);
    expect(
      toolRequiresExplicitApproval("renamed_read", {
        connectorId: "mcp",
        toolName: "list_crm_candidates",
      }),
    ).toBe(false);
  });

  it.each([
    "reply_to_email",
    "create_lead",
    "add_leads_to_campaign_or_list_bulk",
    "activate_campaign",
  ])("requires a one-time human decision for the resolved protected operation %s", (toolName) => {
    expect(toolRequiresExplicitApproval("renamed_action", { connectorId: "mcp", toolName })).toBe(
      true,
    );
    expect(toolRequiresExplicitApproval(`mcp__example__${toolName}`)).toBe(false);
    expect(toolRequiresExplicitApproval("renamed_action", { connectorId: "demo", toolName })).toBe(
      false,
    );
    expect(
      toolRequiresExplicitApproval("renamed_read", { connectorId: "mcp", toolName: "list_emails" }),
    ).toBe(false);
  });

  it.each([
    "GMAIL_SEND_EMAIL",
    "GMAIL_SEND_DRAFT",
    "GMAIL_FORWARD_MESSAGE",
    "GMAIL_REPLY_TO_THREAD",
    "GOOGLECALENDAR_CREATE_EVENT",
    "GOOGLECALENDAR_UPDATE_EVENT",
    "GOOGLECALENDAR_PATCH_EVENT",
    "GOOGLECALENDAR_DELETE_EVENT",
    "GOOGLECALENDAR_EVENTS_MOVE",
    "GOOGLECALENDAR_QUICK_ADD",
    "GOOGLECALENDAR_REMOVE_ATTENDEE",
    "GOOGLECALENDAR_EVENTS_IMPORT",
  ])("requires one-time approval for the resolved Composio action %s", (operation) => {
    for (const toolName of [operation, operation.toLowerCase(), `g${operation.slice(1)}`]) {
      expect(
        toolRequiresExplicitApproval("renamed_action", { connectorId: "composio", toolName }),
      ).toBe(true);
      expect(toolRequiresExplicitApproval(operation)).toBe(false);
      expect(toolRequiresExplicitApproval("renamed_action", { connectorId: "mcp", toolName })).toBe(
        false,
      );
    }
  });

  it.each(["GMAIL_SEND_EMAIL", "GOOGLECALENDAR_REMOVE_ATTENDEE", "GOOGLECALENDAR_EVENTS_IMPORT"])(
    "finds protected %s in nested Composio batches without changing their arguments",
    (operation) => {
      const args = {
        tools: [
          { tool_slug: "GMAIL_FETCH_EMAILS", arguments: {} },
          {
            tool_slug: "composio_multi_execute_tool",
            arguments: {
              tools: [{ tool_slug: operation.toLowerCase(), arguments: {} }],
            },
          },
        ],
      };
      const original = structuredClone(args);
      expect(
        toolRequiresExplicitApproval(
          "renamed_batch",
          { connectorId: "composio", toolName: "COMPOSIO_MULTI_EXECUTE_TOOL" },
          args,
        ),
      ).toBe(true);
      expect(args).toEqual(original);
      expect(
        toolRequiresExplicitApproval(
          "renamed_batch",
          { connectorId: "demo", toolName: "COMPOSIO_MULTI_EXECUTE_TOOL" },
          args,
        ),
      ).toBe(false);
    },
  );

  it.each([
    "GMAIL_FETCH_EMAILS",
    "GMAIL_FETCH_MESSAGE_BY_THREAD_ID",
    "GMAIL_CREATE_EMAIL_DRAFT",
    "GOOGLECALENDAR_FREE_BUSY_QUERY",
    "GOOGLECALENDAR_FIND_FREE_SLOTS",
    "GOOGLECALENDAR_EVENTS_GET",
    "GOOGLECALENDAR_EVENTS_LIST",
    "GMAIL_SEND_EMAIL_UNKNOWN",
    "GOOGLECALENDAR_REMOVE_ATTENDEE_UNKNOWN",
    "GOOGLECALENDAR_EVENTS_IMPORT_UNKNOWN",
  ])("does not add mandatory approval to the Composio operation %s", (toolName) => {
    const args = { tools: [{ tool_slug: "GMAIL_SEND_EMAIL", arguments: {} }] };
    expect(
      toolRequiresExplicitApproval("renamed_action", { connectorId: "composio", toolName }, args),
    ).toBe(false);
  });

  it("does not add mandatory approval to a nested batch of reads", () => {
    expect(
      toolRequiresExplicitApproval(
        "renamed_batch",
        { connectorId: "composio", toolName: "COMPOSIO_MULTI_EXECUTE_TOOL" },
        {
          tools: [
            { tool_slug: "GOOGLECALENDAR_FREE_BUSY_QUERY", arguments: {} },
            {
              tool_slug: "COMPOSIO_MULTI_EXECUTE_TOOL",
              arguments: { tools: [{ tool_slug: "GMAIL_FETCH_EMAILS", arguments: {} }] },
            },
          ],
        },
      ),
    ).toBe(false);
  });

  it.each([
    [
      "https://calendarmcp.googleapis.com/mcp/v1",
      ["create_event", "update_event", "delete_event", "respond_to_event"],
      "calendar",
    ],
  ])(
    "requires one-time approval only for exact official Google writes at %s",
    (endpoint, operations, prefix) => {
      for (const operation of operations)
        for (const name of [operation, `${prefix}.${operation}`]) {
          const route = { connectorId: "mcp", toolName: name };
          expect(toolRequiresExplicitApproval("renamed", route, {}, endpoint)).toBe(true);
          expect(
            toolRequiresExplicitApproval("renamed", route, {}, "https://example.test/mcp"),
          ).toBe(false);
          for (const equivalent of [
            `${endpoint}?other=1`,
            `${endpoint}/`,
            endpoint.replace(".com/", ".com:443/"),
            endpoint.replace("googleapis.com", "GOOGLEAPIS.COM"),
          ])
            expect(toolRequiresExplicitApproval("renamed", route, {}, equivalent)).toBe(true);
          for (const foreign of [
            endpoint.replace("googleapis.com", "googleapis.com.evil.test"),
            endpoint.replace("/mcp/v1", "/other"),
            endpoint.replace("https:", "http:"),
            "invalid",
          ])
            expect(toolRequiresExplicitApproval("renamed", route, {}, foreign)).toBe(false);
        }
      expect(
        toolRequiresExplicitApproval(
          "renamed",
          { connectorId: "mcp", toolName: "list_events" },
          {},
          endpoint,
        ),
      ).toBe(false);
    },
  );

  it.each(["create_draft", "label_message", "label_thread", "unlabel_message", "unlabel_thread"])(
    "does not require a human decision for internal Gmail %s",
    (toolName) => {
      for (const name of [toolName, `gmail.${toolName}`])
        expect(
          toolRequiresExplicitApproval(
            "renamed",
            { connectorId: "mcp", toolName: name },
            {},
            "https://gmailmcp.googleapis.com/mcp/v1",
          ),
        ).toBe(false);
    },
  );

  it.each([
    "create_booking",
    "reschedule_booking",
    "cancel_booking",
    "confirm_booking",
    "add_booking_attendee",
  ])("requires one-time approval for the official Cal.com %s operation", (toolName) => {
    const route = { connectorId: "mcp", toolName };
    for (const endpoint of [
      "https://mcp.cal.com/mcp",
      "https://mcp.cal.com/mcp?toolsets=bookings,availability",
      "https://MCP.CAL.COM:443/mcp/",
    ])
      expect(toolRequiresExplicitApproval("renamed", route, {}, endpoint)).toBe(true);
    for (const endpoint of [
      "https://example.test/mcp",
      "https://mcp.cal.com.evil.test/mcp",
      "https://mcp.cal.com/other",
      "http://mcp.cal.com/mcp",
    ])
      expect(toolRequiresExplicitApproval("renamed", route, {}, endpoint)).toBe(false);
    for (const read of [
      "get_me",
      "get_event_types",
      "get_event_type",
      "get_availability",
      "get_busy_times",
      "get_connected_calendars",
      "get_conferencing_apps",
    ])
      expect(
        toolRequiresExplicitApproval(
          "renamed",
          { ...route, toolName: read },
          {},
          "https://mcp.cal.com/mcp",
        ),
      ).toBe(false);
  });

  it("requires approval for consequential builtins and destination writes", () => {
    expect(toolRequiresApproval("destination.write", false)).toBe(true);
    expect(toolRequiresApproval("destination.write", true)).toBe(true);
    expect(toolRequiresApproval("secret_request", false)).toBe(true);
    expect(toolRequiresApproval("forget_secret", false)).toBe(true);
    expect(toolRequiresApproval("list_secrets", false)).toBe(false);
    expect(toolRequiresApproval("delete_bot", false)).toBe(true);
    expect(toolRequiresApproval("archive_bot", false)).toBe(true);
    expect(toolRequiresApproval("cloud_agent_launch", false)).toBe(true);
    expect(toolRequiresApproval("create_space", false)).toBe(true);
    expect(toolRequiresExplicitApproval("create_space")).toBe(true);
    expect(toolRequiresExplicitApproval("memory")).toBe(false);
    expect(toolRequiresExplicitApproval("archive_bot")).toBe(false);
  });

  it("does not gate read-only or local work", () => {
    for (const name of [
      "list_files",
      "computer_observe",
      "read_file",
      "write_file",
      "shell",
      "memory",
      "spawn_bot",
    ]) {
      expect(toolRequiresApproval(name, false)).toBe(false);
    }
  });

  it("gates connector executes except obvious reads", () => {
    expect(toolRequiresApproval("gmail_send_email", true)).toBe(true);
    expect(toolRequiresApproval("crm_create_note", true)).toBe(true);
    expect(toolRequiresApproval("get_contact", true)).toBe(false);
    expect(toolRequiresApproval("contacts_get", true)).toBe(false);
    expect(toolRequiresApproval("GMAIL_LIST_THREADS", true)).toBe(false);
    expect(toolRequiresApproval("list_messages", true)).toBe(false);
    expect(toolRequiresApproval("search_threads", true)).toBe(false);
    expect(toolRequiresApproval("find_user", true)).toBe(false);
    expect(toolRequiresApproval("read_inbox", true)).toBe(false);
    expect(toolRequiresApproval("contacts_get_or_create", true)).toBe(true);
    expect(toolRequiresApproval("notion_search_and_update", true)).toBe(true);
    expect(toolRequiresApproval("crm_get_then_upsert", true)).toBe(true);
  });
});

describe("connectorToolRequiresApproval", () => {
  it("matches read-only connector tool names", () => {
    expect(connectorToolRequiresApproval("list_items")).toBe(false);
    expect(connectorToolRequiresApproval("send_message")).toBe(true);
  });

  it("requires approval for a declared write whatever its name says", () => {
    expect(connectorToolRequiresApproval("read_profile_card", false)).toBe(true);
    expect(connectorToolRequiresApproval("find_validator_record", false)).toBe(true);
    expect(connectorToolRequiresApproval("read_profile_card", true)).toBe(false);
    expect(connectorToolRequiresApproval("read_profile_card")).toBe(false);
  });

  it("never lets a declared read relax a mutating or ambiguous name", () => {
    expect(connectorToolRequiresApproval("delete_item", true)).toBe(true);
    expect(connectorToolRequiresApproval("get_or_create_contact", true)).toBe(true);
    expect(connectorToolRequiresApproval("profile_card", true)).toBe(true);
  });
});

describe("resolveActionApprovalDetail", () => {
  it("applies category rules to declared writes with read-looking names", () => {
    const rules = [
      { effect: "require_approval" as const, matchKind: "category" as const, matchValue: "email" },
    ];
    const base = { toolName: "gmail_read_thread", connectorKind: "gmail", rules };
    expect(resolveActionApprovalDetail(base).decision).toBe("allow");
    expect(resolveActionApprovalDetail({ ...base, readOnly: false }).decision).toBe("ask");
  });
});

describe("externalTextTriggerToolRefusal", () => {
  const mcp = (toolName: string) => ({ connectorId: "mcp", toolName });

  it("refuses sends and outbound record changes on messaging-triggered runs", () => {
    expect(
      externalTextTriggerToolRefusal(
        "messaging",
        "mcp__mail__reply_to_email",
        true,
        mcp("reply_to_email"),
      ),
    ).toBe(EXTERNAL_TEXT_TRIGGER_REFUSAL);
    expect(
      externalTextTriggerToolRefusal("messaging", "composio_execute", true, {
        connectorId: "composio",
        toolName: "GMAIL_SEND_EMAIL",
      }),
    ).toBe(EXTERNAL_TEXT_TRIGGER_REFUSAL);
    expect(
      externalTextTriggerToolRefusal(
        "messaging",
        "gmail_send_email",
        true,
        undefined,
        undefined,
        null,
        false,
      ),
    ).toBe(EXTERNAL_TEXT_TRIGGER_REFUSAL);
    expect(
      externalTextTriggerToolRefusal(
        "messaging",
        "mcp__crm__delete_lead",
        true,
        mcp("delete_lead"),
      ),
    ).toBe(EXTERNAL_TEXT_TRIGGER_REFUSAL);
    expect(
      externalTextTriggerToolRefusal(
        "messaging",
        "mcp__crm__add_leads_to_campaign_or_list_bulk",
        true,
        mcp("add_leads_to_campaign_or_list_bulk"),
      ),
    ).toBe(EXTERNAL_TEXT_TRIGGER_REFUSAL);
    expect(
      externalTextTriggerToolRefusal(
        "messaging",
        "mcp__calendar__create_event",
        true,
        mcp("create_event"),
        {},
        "https://calendarmcp.googleapis.com/mcp/v1",
      ),
    ).toBe(EXTERNAL_TEXT_TRIGGER_REFUSAL);
  });

  it("keeps reads and drafts available on messaging-triggered runs", () => {
    for (const [name, route, readOnly] of [
      ["mcp__mail__search_threads", mcp("search_threads"), true],
      ["mcp__mail__create_draft", mcp("create_draft"), undefined],
      ["mcp__crm__get_lead", mcp("get_lead"), undefined],
      ["mcp__crm__update_lead", mcp("update_lead"), undefined],
    ] as const) {
      expect(
        externalTextTriggerToolRefusal("messaging", name, true, route, undefined, null, readOnly),
      ).toBeUndefined();
    }
    for (const name of [
      "recruiting_reply",
      "recruiting_crm_import",
      "read_file",
      "write_file",
      "web_search",
      "memory",
    ]) {
      expect(externalTextTriggerToolRefusal("messaging", name, false)).toBeUndefined();
    }
  });

  it("does not apply to attended, routine or webhook triggers", () => {
    for (const trigger of [
      "user",
      "follow_up",
      "routine",
      "webhook",
      "bot_message",
      "cloud_agent",
    ]) {
      expect(
        externalTextTriggerToolRefusal(
          trigger,
          "mcp__mail__reply_to_email",
          true,
          mcp("reply_to_email"),
        ),
      ).toBeUndefined();
      expect(externalTextTriggerToolRefusal(trigger, "gmail_send_email", true)).toBeUndefined();
    }
  });
});

describe("unattendedMemoryWrite", () => {
  const write = { command: "create", path: "/memories/agent/MEMORY.md" };
  const refusal = (
    trigger: string,
    toolName: string,
    readExternalText: boolean,
    args: Record<string, unknown> = write,
  ) =>
    unattendedMemoryWrite({
      trigger,
      toolName,
      args,
      readExternalText: () => readExternalText,
    });

  it("keeps a teammate handoff's memory rights", async () => {
    expect(await refusal("bot_message", "memory", true)).toBeUndefined();
  });

  it.each([
    ["recruiting_checkin", { confirm: true }],
    ["routine", { refusal: UNATTENDED_MEMORY_WRITE_REFUSAL }],
    ["tickets", { refusal: UNATTENDED_MEMORY_WRITE_REFUSAL }],
    ["recruiting_research", { refusal: UNATTENDED_MEMORY_WRITE_REFUSAL }],
    ["cloud_agent", { refusal: UNATTENDED_MEMORY_WRITE_REFUSAL }],
  ])(
    "holds memory and skill writes in a %s run after external text",
    async (trigger, held) => {
      for (const command of ["create", "str_replace", "insert", "delete", "rename"])
        expect(await refusal(trigger, "memory", true, { ...write, command })).toEqual(held);
      // Reading memory changes nothing a later run follows.
      for (const command of ["view", "search"])
        expect(await refusal(trigger, "memory", true, { command })).toBeUndefined();
      // A written SKILL.md is saved as a skill, so it is the same durable write.
      expect(
        await refusal(trigger, "write_file", true, { path: "skills/reply/SKILL.md" }),
      ).toEqual(held);
      expect(await refusal(trigger, "memory", false)).toBeUndefined();
    },
  );

  it.each(["webhook", "messaging"])("refuses a %s prompt's memory write", async (trigger) => {
    expect(await refusal(trigger, "memory", false)).toEqual({
      refusal: UNATTENDED_MEMORY_WRITE_REFUSAL,
    });
  });

  it("keeps business records autonomous and attended runs unchanged", async () => {
    for (const name of [
      "recruiting_candidates",
      "recruiting_feedback",
      "recruiting_notes",
      "recruiting_crm_import",
      "write_file",
      "mcp__crm__crm_update_candidate_stage",
    ])
      expect(await refusal("webhook", name, true)).toBeUndefined();
    for (const trigger of ["user", "follow_up", "call_end"])
      expect(await refusal(trigger, "memory", true)).toBeUndefined();
  });

  it("counts connector results and external-text built-ins, not memory reads", () => {
    expect(toolReadsExternalText("mcp__mail__get_email", true)).toBe(true);
    expect(toolReadsExternalText("web_fetch", false)).toBe(true);
    expect(toolReadsExternalText("memory", false)).toBe(false);
  });
});

describe("unattendedTriggerToolRequiresApproval", () => {
  it("forces approval for webhook-triggered local side effects", () => {
    for (const name of ["shell", "browser_act", "computer_act"]) {
      expect(unattendedTriggerToolRequiresApproval("webhook", name, false)).toBe(true);
    }
  });

  it("allows webhook-triggered reads to stay unattended", () => {
    for (const name of [
      "computer_observe",
      "read_file",
      "web_search",
      "browser_snapshot",
      "request_takeover",
      "recruiting_candidates",
      "recruiting_crm_target",
      "recruiting_crm_import",
      "recruiting_role",
      "recruiting_feedback",
      "recruiting_shortlist",
      "memory",
      "write_file",
    ]) {
      expect(unattendedTriggerToolRequiresApproval("webhook", name, false)).toBe(false);
    }
    expect(unattendedTriggerToolRequiresApproval("webhook", "github_get_issue", true)).toBe(false);
  });

  it("forces approval for webhook-triggered connector writes regardless of normal rules", () => {
    expect(unattendedTriggerToolRequiresApproval("webhook", "github_create_issue", true)).toBe(
      true,
    );
    expect(unattendedTriggerToolRequiresApproval("user", "shell", false)).toBe(false);
  });

  it("forces approval for webhook-triggered declared writes with read-looking names", () => {
    for (const name of ["read_profile_card", "find_validator_record", "get_status"]) {
      expect(unattendedTriggerToolRequiresApproval("webhook", name, true, false)).toBe(true);
      expect(toolRequiresApproval(name, true, false)).toBe(true);
    }
    expect(unattendedTriggerToolRequiresApproval("webhook", "read_profile_card", true, true)).toBe(
      false,
    );
    expect(unattendedTriggerToolRequiresApproval("webhook", "delete_record", true, true)).toBe(
      true,
    );
    expect(unattendedTriggerToolRequiresApproval("user", "read_profile_card", true, false)).toBe(
      false,
    );
  });
});

describe("isApprovalAskBlock", () => {
  it("detects allow/deny approval cards", () => {
    expect(
      isApprovalAskBlock({
        kind: "ask",
        approvalEffectId: "effect-1",
        actions: [
          { id: "allow", label: "Allow once" },
          { id: "always", label: "Always allow" },
          { id: "deny", label: "Deny" },
        ],
      }),
    ).toBe(true);
    expect(isApprovalAskBlock({ kind: "ask" })).toBe(false);
    expect(
      isApprovalAskBlock({
        kind: "ask",
        approvalEffectId: "effect-1",
        actions: [{ id: "deny", label: "No" }],
      }),
    ).toBe(false);
  });
});

describe("isSecretAskBlock", () => {
  it("detects masked secret asks", () => {
    expect(isSecretAskBlock({ kind: "ask", input: "secret" })).toBe(true);
    expect(isSecretAskBlock({ kind: "ask", input: "text" })).toBe(false);
    expect(
      isSecretAskBlock({
        kind: "ask",
        input: "secret",
        approvalEffectId: "effect-1",
      }),
    ).toBe(false);
  });
});

describe("connectorKindFromToolName", () => {
  it("uses the first underscore segment", () => {
    expect(connectorKindFromToolName("gmail_send_email")).toBe("gmail");
  });

  it("prefers the longest matching connected provider slug", () => {
    expect(
      connectorKindFromToolName("microsoft_outlook_send_email", ["microsoft", "microsoft_outlook"]),
    ).toBe("microsoft_outlook");
  });
});

describe("resolveActionApproval", () => {
  const alwaysAllowDestination: ActionApprovalRule[] = [
    { effect: "always_allow", matchKind: "tool", matchValue: "destination.write" },
  ];
  const requireEmail: ActionApprovalRule[] = [
    { effect: "require_approval", matchKind: "category", matchValue: "email" },
  ];
  const requireDestination: ActionApprovalRule[] = [
    { effect: "require_approval", matchKind: "tool", matchValue: "destination.write" },
  ];

  it("skips approval when always-allow matches", () => {
    expect(
      resolveActionApproval({
        toolName: "destination.write",
        rules: alwaysAllowDestination,
      }),
    ).toBe("allow");
  });

  it("requires approval for email even when always-allow would match another tool", () => {
    expect(
      resolveActionApproval({
        toolName: "gmail_send_email",
        rules: [...alwaysAllowDestination, ...requireEmail],
      }),
    ).toBe("ask");
  });

  it("does not apply consequential categories to connector reads", () => {
    expect(
      resolveActionApproval({
        toolName: "gmail_list_threads",
        rules: requireEmail,
      }),
    ).toBe("allow");
  });

  it("lets an explicit rule gate a tool that is exempt by default", () => {
    expect(
      resolveActionApproval({
        toolName: "shell",
        rules: [{ effect: "require_approval", matchKind: "tool", matchValue: "shell" }],
      }),
    ).toBe("ask");
  });

  it("lets require_approval beat always-allow at the same specificity", () => {
    expect(
      resolveActionApproval({
        toolName: "destination.write",
        rules: [...alwaysAllowDestination, ...requireDestination],
      }),
    ).toBe("ask");
  });

  it("allows actions by default when no rules match", () => {
    expect(
      resolveActionApproval({
        toolName: "list_files",
        rules: [],
      }),
    ).toBe("allow");
    expect(
      resolveActionApproval({
        toolName: "destination.write",
        rules: [],
      }),
    ).toBe("allow");
  });

  it("lets a tool exception override a broader category rule", () => {
    expect(
      resolveActionApproval({
        toolName: "gmail_send_email",
        rules: [
          ...requireEmail,
          { effect: "always_allow", matchKind: "tool", matchValue: "gmail_send_email" },
        ],
      }),
    ).toBe("allow");
  });

  it("labels always-allow vs default allow", () => {
    expect(
      resolveActionApprovalDetail({
        toolName: "destination.write",
        rules: alwaysAllowDestination,
      }),
    ).toMatchObject({ decision: "allow", source: "always_allow" });
    expect(
      resolveActionApprovalDetail({
        toolName: "destination.write",
        rules: [],
      }),
    ).toMatchObject({ decision: "allow", source: "default" });
  });
});

describe("planActionGate", () => {
  const consequential = true;

  it("lets require_approval win without judging", () => {
    expect(
      planActionGate({
        resolved: {
          decision: "ask",
          source: "require_approval",
          matchingRules: [],
        },
        consequential,
        autoReviewEnabled: true,
        checkerConfigured: true,
      }),
    ).toBe("ask");
  });

  it("lets always_allow skip the judge", () => {
    expect(
      planActionGate({
        resolved: {
          decision: "allow",
          source: "always_allow",
          matchingRules: [],
        },
        consequential,
        autoReviewEnabled: true,
        checkerConfigured: true,
      }),
    ).toBe("allow");
  });

  it("judges consequential default actions when auto review is ready", () => {
    expect(
      planActionGate({
        resolved: { decision: "allow", source: "default", matchingRules: [] },
        consequential,
        autoReviewEnabled: true,
        checkerConfigured: true,
      }),
    ).toBe("judge");
  });

  it("stays YOLO when auto review is off or checker missing", () => {
    expect(
      planActionGate({
        resolved: { decision: "allow", source: "default", matchingRules: [] },
        consequential,
        autoReviewEnabled: false,
        checkerConfigured: true,
      }),
    ).toBe("allow");
    expect(
      planActionGate({
        resolved: { decision: "allow", source: "default", matchingRules: [] },
        consequential,
        autoReviewEnabled: true,
        checkerConfigured: false,
      }),
    ).toBe("allow");
  });

  it("does not judge non-consequential tools", () => {
    expect(
      planActionGate({
        resolved: { decision: "allow", source: "default", matchingRules: [] },
        consequential: false,
        autoReviewEnabled: true,
        checkerConfigured: true,
      }),
    ).toBe("allow");
  });
});

describe("applyJudgeDecision", () => {
  it("maps pass and ask", () => {
    expect(applyJudgeDecision({ decision: "pass", consequential: true })).toBe("allow");
    expect(applyJudgeDecision({ decision: "ask", consequential: true })).toBe("ask");
  });

  it("fails closed on consequential checker errors and open on exempt", () => {
    expect(applyJudgeDecision({ decision: "error", consequential: true })).toBe("ask");
    expect(applyJudgeDecision({ decision: "error", consequential: false })).toBe("allow");
  });
});

describe("native bound approval envelopes", () => {
  it("preserves exact direct and catalog routes and arguments", () => {
    const route = {
      connectorId: "mcp",
      resourceId: "server",
      resourceRevision: 2,
      toolName: "get_crm_role",
    };
    const args = { p_org: "exact organization", p_role: "exact role" };
    const marker = "__rakazoCatalogTool";
    expect(
      boundDirectApprovalDetails(boundDirectApprovalRequest(route, args, marker), marker),
    ).toEqual({ route, args });
    const wrapperArgs = { id: "server:get_crm_role", arguments: args };
    expect(
      catalogApprovalDetails(
        catalogApprovalRequest("connectors_execute_tool", wrapperArgs, marker, route),
        marker,
      ),
    ).toEqual({ toolName: "connectors_execute_tool", args: wrapperArgs, route });
  });

  it("keeps legacy catalog parsing separate from bound direct envelopes", () => {
    const marker = "__rakazoCatalogTool";
    expect(
      catalogApprovalDetails(catalogApprovalRequest("mcp_execute_tool", {}, marker), marker),
    ).toEqual({ toolName: "mcp_execute_tool", args: {} });
    expect(
      boundDirectApprovalDetails([marker, "direct", { route: [], args: {} }], marker),
    ).toBeUndefined();
    expect(catalogApprovalDetails([marker, "other", {}], marker)).toBeUndefined();
  });
});

describe("owner block and hide rules", () => {
  const rules: ActionApprovalRule[] = [
    { effect: "always_allow", matchKind: "tool", matchValue: "gmail_send_email" },
    { effect: "block", matchKind: "connector", matchValue: "gmail" },
    { effect: "hide", matchKind: "tool", matchValue: "shell" },
  ];

  it("blocks at every match level and never turns into allow or ask", () => {
    expect(blockedToolEffect({ toolName: "gmail_send_email", rules })).toBe("block");
    expect(blockedToolEffect({ toolName: "shell", rules })).toBe("hide");
    expect(blockedToolEffect({ toolName: "web_fetch", rules })).toBeUndefined();
    expect(resolveActionApprovalDetail({ toolName: "shell", rules }).source).toBe("default");
  });

  it("leaves only hidden tools out of the model's list", () => {
    const listed = withoutHiddenTools(
      [{ name: "shell" }, { name: "gmail_send_email" }, { name: "web_fetch" }],
      rules,
    );
    expect(listed.map((tool) => tool.name)).toEqual(["gmail_send_email", "web_fetch"]);
  });
});
