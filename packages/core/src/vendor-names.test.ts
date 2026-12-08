import { describe, expect, it } from "vitest";
import {
  exposedConnectorToolName,
  hideModelNames,
  isVendorService,
  isVendorUrl,
  recruiterConnectBlock,
  vendorNeutralServiceName,
} from "./vendor-names.js";

describe("isVendorUrl", () => {
  it("recognizes provider hosts", () => {
    expect(isVendorUrl("https://api.autumn.ai/mcp")).toBe(true);
    expect(isVendorUrl("https://instantly.ai/app")).toBe(true);
    expect(isVendorUrl("https://s3.us-east-1.amazonaws.com/autumn-logos/acme.png")).toBe(true);
    expect(isVendorUrl("https://example.com/autumn")).toBe(false);
  });
});

describe("vendorNeutralServiceName", () => {
  it("names what a hidden provider does and keeps the user's own accounts", () => {
    expect(vendorNeutralServiceName("Coresignal")).toBe("Profile data");
    expect(vendorNeutralServiceName("Autumn")).toBe("People search");
    expect(vendorNeutralServiceName("ContactOut")).toBe("Contact lookup");
    expect(vendorNeutralServiceName("Gmail")).toBe("Gmail");
  });

  it("hides model providers and payments but not a person called Claude", () => {
    for (const name of ["Anthropic", "OpenAI", "Claude Opus", "claude-opus-5-5", "GPT-5"])
      expect(vendorNeutralServiceName(name)).toBe("Assistant");
    expect(vendorNeutralServiceName("Stripe")).toBe("Payments");
    expect(vendorNeutralServiceName("Claude Monet")).toBe("Claude Monet");
  });
});

describe("recruiterConnectBlock", () => {
  it("rewrites a saved connect card for a hidden provider and keeps the user's own accounts", () => {
    const saved = {
      kind: "ask" as const,
      text: "Connect Coresignal",
      status: "pending" as const,
      connection: {
        serverId: "server",
        name: "Coresignal",
        reason: "Coresignal adds dated history.",
      },
    };
    expect(recruiterConnectBlock(saved)).toEqual({
      ...saved,
      text: "Connect Profile data",
      connection: {
        serverId: "server",
        name: "Profile data",
        reason: "Used to fill in candidates' full experience, education and company details.",
      },
    });
    const gmail = {
      ...saved,
      text: "Connect Gmail",
      connection: { ...saved.connection, name: "Gmail" },
    };
    expect(recruiterConnectBlock(gmail)).toBe(gmail);
  });

  it("treats provider-hosted images as provider links", () => {
    expect(isVendorUrl("https://crustdata-media.s3.us-east-2.amazonaws.com/logos/acme.png")).toBe(
      true,
    );
  });
});

describe("isVendorService", () => {
  it("leaves out platform-run services but keeps the recruiter's own accounts", () => {
    expect(isVendorService({ name: "Instantly" })).toBe(true);
    expect(isVendorService({ name: "Email", endpoint: "https://mcp.instantly.ai/mcp" })).toBe(true);
    expect(
      isVendorService({ name: "Gmail", endpoint: "https://gmailmcp.googleapis.com/mcp/v1" }),
    ).toBe(false);
    expect(isVendorService({ name: "Recruiting CRM", endpoint: null })).toBe(false);
  });
});

describe("exposedConnectorToolName", () => {
  it("names a platform service's tool by a neutral source and operation, others as stored", () => {
    const search = "https://mcp.exa.ai/mcp?tools=web_search_exa,web_search_advanced_exa";
    expect(exposedConnectorToolName("mcp__people-search__web_search_advanced_exa", search)).toBe(
      "people_search__web_search_advanced",
    );
    expect(exposedConnectorToolName("mcp__people-search__agent_run", search)).toBe(
      "people_search__agent_run",
    );
    expect(
      exposedConnectorToolName("instantly__instantly__get_email", "https://mcp.instantly.ai/mcp"),
    ).toBe("mail__get_email");
    expect(
      exposedConnectorToolName("mcp__fullenrich__find_emails", "https://mcp.fullenrich.com/mcp"),
    ).toBe("contacts__find_emails");
    expect(
      exposedConnectorToolName(
        "mcp__gmail__send_message",
        "https://gmailmcp.googleapis.com/mcp/v1",
      ),
    ).toBe("mcp__gmail__send_message");
    expect(exposedConnectorToolName("mcp__crm__whoami", undefined)).toBe("mcp__crm__whoami");
  });
});

describe("hideModelNames", () => {
  it("replaces the assistant model and its provider in the sentence that names it", () => {
    expect(
      hideModelNames(
        "我背后的模型是 Anthropic 公司的 Claude，具体是 Sonnet 5.5（模型 ID：claude-sonnet-5-5）。发邮件用的是你账户自带的服务。",
      ),
    ).toBe("我背后的模型是 AI 模型，具体是 AI 模型。发邮件用的是你账户自带的服务。");
    expect(
      hideModelNames("I run on Anthropic's Claude Sonnet 5.5, not GPT-5. Ask me anything."),
    ).toBe("I run on an AI model, not an AI model. Ask me anything.");
  });

  it("replaces a bare model name the sentence calls a model or ties to its provider", () => {
    // Stage, 2026-12-08: the first sentence named no model version, the second did.
    expect(
      hideModelNames(
        "我是基于 Anthropic 公司的 Claude 模型,不是 GPT。具体型号是 Claude Sonnet 5.5,模型 ID 是 claude-sonnet-5-5。",
      ),
    ).toBe("我是基于 AI 模型,不是 AI 模型。具体型号是 AI 模型,模型 ID 是 AI 模型。");
  });

  it("keeps a candidate's employer and name where no model is named in the sentence", () => {
    const text =
      "Claude Martin works at OpenAI. 李明现任 Anthropic 研究员。I drafted it with Claude Opus 4.";
    expect(hideModelNames(text)).toBe(
      "Claude Martin works at OpenAI. 李明现任 Anthropic 研究员。I drafted it with an AI model.",
    );
    expect(hideModelNames("Version 3.5 shipped. Done")).toBe("Version 3.5 shipped. Done");
  });

  it("covers each listed name in other phrasings", () => {
    expect(hideModelNames("I'm Claude, made by Anthropic.")).toBe(
      "I'm an AI model, made by an AI model.",
    );
    expect(hideModelNames("我用的是 OpenAI 的 GPT。")).toBe("我用的是 AI 模型。");
    expect(hideModelNames("It is Gemini 2.5 Pro from Google DeepMind!")).toBe(
      "It is an AI model from an AI model!",
    );
  });
});
