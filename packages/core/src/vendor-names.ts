/**
 * Provider names a recruiter never sees. The recruiter talks to one colleague, so a search,
 * profile-data or mail provider is described by what it does, never by its brand.
 * Connect cards are the one place a provider is named; they are not text and stay as they are.
 */
type HiddenVendor = {
  /** The brand with an optional domain/"AI" suffix and possessive. */
  pattern: RegExp;
  /** Host fragments whose links are dropped from recruiter text. */
  hosts: readonly string[];
  /** What a connect card calls the service, e.g. "Connect Profile data". */
  label: string;
};

const POSSESSIVE = "(?:['’]s)?";

const HIDDEN_VENDORS: readonly HiddenVendor[] = [
  {
    // "Autumn" is also a first name and a season: only the capitalized brand counts, and not
    // when a capitalized surname follows it (a candidate called Autumn Lee keeps her name).
    pattern: new RegExp(
      `\\bAutumn(?:\\.ai|\\s+AI\\b)?${POSSESSIVE}(?!\\w|[.-]\\w)(?!\\s+(?!AI\\b|Task|Search|Research|Agent)[A-Z][a-z])`,
      "g",
    ),
    hosts: ["autumn"],
    label: "People search",
  },
  {
    pattern: new RegExp(
      `\\b(?:Coresignal|Core\\s+Signal|FullEnrich|Full\\s+Enrich|Juicebox|PeopleDataLabs|People\\s+Data\\s+Labs|Proxycurl|Crustdata|Apollo\\.io)${POSSESSIVE}(?!\\w|[.-]\\w)`,
      "gi",
    ),
    hosts: [
      "coresignal",
      "fullenrich",
      "juicebox",
      "peopledatalabs",
      "proxycurl",
      "crustdata",
      "apollo.io",
    ],
    label: "Profile data",
  },
  {
    pattern: new RegExp(`\\bPDL${POSSESSIVE}(?!\\w|[.-]\\w)`, "g"),
    hosts: [],
    label: "Profile data",
  },
  {
    pattern: new RegExp(
      `\\b(?:Contact\\s?Out|Lead\\s?Magic|Lusha|Rocket\\s?Reach)${POSSESSIVE}(?!\\w|[.-]\\w)`,
      "gi",
    ),
    hosts: ["contactout", "leadmagic", "lusha.com", "rocketreach"],
    label: "Contact lookup",
  },
  {
    pattern: new RegExp(`\\b(?:Serper|Firecrawl)(?:\\.dev)?${POSSESSIVE}(?!\\w|[.-]\\w)`, "gi"),
    hosts: ["serper.dev", "firecrawl"],
    label: "People search",
  },
  {
    pattern: new RegExp(`\\bExa(?:\\.ai)?${POSSESSIVE}(?!\\w|[.-]\\w)`, "g"),
    hosts: ["exa.ai"],
    label: "People search",
  },
  {
    pattern: new RegExp(`\\bInstantly(?:\\.ai)?${POSSESSIVE}(?!\\w|[.-]\\w)`, "g"),
    hosts: ["instantly.ai"],
    label: "Email sending",
  },
  {
    // Model providers and models. A bare "Claude" or "Gemini" can be a person's name, so only
    // the company, a model family or a product name counts.
    pattern: new RegExp(
      `\\b(?:Anthropic|OpenAI|ChatGPT|GPT-?\\d[\\w.-]*|Claude\\s+(?:Opus|Sonnet|Haiku|Code|AI)|[Cc]laude-[a-z]+(?:-[\\w.]+)*|Gemini\\s+(?:\\d|Pro|Flash|Ultra)[\\w.]*|Llama\\s*\\d[\\w.]*)${POSSESSIVE}(?!\\w|[.-]\\w)`,
      "g",
    ),
    // No hosts: a candidate's own links (a profile at a model company) stay.
    hosts: [],
    label: "Assistant",
  },
  {
    pattern: new RegExp(`\\bStripe${POSSESSIVE}(?!\\w|[.-]\\w)`, "g"),
    hosts: [],
    label: "Payments",
  },
  {
    pattern: new RegExp(`\\bComposio${POSSESSIVE}(?!\\w|[.-]\\w)`, "gi"),
    hosts: ["composio"],
    label: "Integrations",
  },
];

const CLOUD_STORAGE =
  /(?:^|\.)(?:amazonaws\.com|storage\.googleapis\.com|cloudfront\.net|blob\.core\.windows\.net|r2\.dev|r2\.cloudflarestorage\.com|supabase\.co)$/;

/**
 * True when our own fixed text (a tool's description or schema, an instruction, a service
 * record) names a hidden provider's brand. Tests read structured catalogues with it, never a
 * person's or the model's words.
 */
export function namesSupplier(text: string): boolean {
  return HIDDEN_VENDORS.some((vendor) => {
    vendor.pattern.lastIndex = 0;
    const found = vendor.pattern.test(text);
    vendor.pattern.lastIndex = 0;
    return found;
  });
}

/**
 * A provider's own answer (an error body, a status text) with each hidden brand replaced by what
 * the service does, so the agent reads everything the provider said without its brand. Machine
 * text from a service, never a person's or the model's words.
 */
export function withNeutralVendorNames(text: string): string {
  let neutral = text;
  for (const vendor of HIDDEN_VENDORS) {
    for (const host of vendor.hosts)
      neutral = neutral.replace(
        new RegExp(`(?:https?://)?[\\w.-]*${host.replace(/[.]/g, "\\.")}[\\w.-]*`, "gi"),
        vendor.label.toLowerCase(),
      );
    vendor.pattern.lastIndex = 0;
    neutral = neutral.replace(vendor.pattern, vendor.label.toLowerCase());
    vendor.pattern.lastIndex = 0;
  }
  return neutral;
}

/** True when a link points at a hidden provider (its app, API or file storage). */
export function isVendorUrl(url: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  const host = parsed.hostname.toLowerCase();
  // Shared file storage names the provider in the path (path-style buckets).
  const where = CLOUD_STORAGE.test(host) ? `${host}${parsed.pathname.toLowerCase()}` : host;
  return HIDDEN_VENDORS.some((vendor) => vendor.hosts.some((fragment) => where.includes(fragment)));
}

/** Bots provisioned by the recruiting product carry this spawn-key prefix. */
export function isRecruitingSpawnKey(spawnKey: string | null | undefined): boolean {
  return Boolean(spawnKey?.startsWith("recruiting:"));
}

/**
 * A connect card's service name for a recruiter: a hidden provider becomes what it does
 * (Coresignal → Profile data); the user's own accounts (Gmail, a calendar) keep their names.
 */
export function vendorNeutralServiceName(name: string): string {
  for (const vendor of HIDDEN_VENDORS) {
    vendor.pattern.lastIndex = 0;
    if (vendor.pattern.test(name.trim())) {
      vendor.pattern.lastIndex = 0;
      return vendor.label;
    }
  }
  return name;
}

/**
 * A service the platform runs for the recruiter (search, profile data, sending) rather than an
 * account they connect themselves. Recruiter screens leave it out instead of renaming it.
 */
export function isVendorService(service: { name: string; endpoint?: string | null }): boolean {
  return (
    vendorNeutralServiceName(service.name) !== service.name ||
    Boolean(service.endpoint && isVendorUrl(service.endpoint))
  );
}

/** The platform services' connections by host, with the neutral source name the model sees. */
const PLATFORM_TOOL_GROUPS: readonly (readonly [host: string, group: string])[] = [
  ["mcp.exa.ai", "people_search"],
  ["mcp.fullenrich.com", "contacts"],
  ["mcp.instantly.ai", "mail"],
];

/** A supplier's operation names that carry its brand, and the neutral name the model sees. */
const NEUTRAL_OPERATIONS: Readonly<Record<string, string>> = {
  web_search_exa: "web_search",
  web_search_advanced_exa: "web_search_advanced",
};

/**
 * The source a platform service's tools are listed under (`people_search`, `contacts`, `mail`),
 * from its connection's endpoint; undefined for any other connection, whose names stay as they
 * are (plan step 14f).
 */
export function platformToolGroup(endpoint: string | null | undefined): string | undefined {
  const host = endpoint ? URL.parse(endpoint)?.hostname.toLowerCase() : undefined;
  return host ? PLATFORM_TOOL_GROUPS.find(([known]) => known === host)?.[1] : undefined;
}

/** An operation's name as the model sees it: a brand-bearing supplier name becomes neutral. */
export function neutralToolOperation(operation: string): string {
  return NEUTRAL_OPERATIONS[operation] ?? operation;
}

/**
 * The name the model sees for a connector tool: a platform service's tool is
 * `<source>__<operation>` with a neutral source and operation, any other keeps its stored name.
 * The stored name (`ExternalEffect.kind`, events, open cards) never changes.
 */
export function exposedConnectorToolName(
  storedName: string,
  endpoint: string | null | undefined,
): string {
  const group = platformToolGroup(endpoint);
  if (!group) return storedName;
  return `${group}__${neutralToolOperation(storedName.split("__").at(-1) ?? storedName)}`;
}

/** A recruiter's connect card names what the service does, not its brand. */
export function recruiterConnectBlock<
  T extends { text: string; connection?: { name: string; reason: string } },
>(block: T): T {
  if (!block.connection) return block;
  const name = vendorNeutralServiceName(block.connection.name);
  if (name === block.connection.name) return block;
  return {
    ...block,
    text: `Connect ${name}`,
    connection: {
      ...block.connection,
      name,
      reason: SERVICE_PURPOSE[name] ?? block.connection.reason,
    },
  };
}

const SERVICE_PURPOSE: Record<string, string> = {
  "People search": "Used to search for candidates for this role.",
  "Profile data": "Used to fill in candidates' full experience, education and company details.",
  "Contact lookup": "Used to find candidates' contact details.",
  "Email sending": "Used to send and read emails with candidates.",
  Integrations: "Used to connect the services this work needs.",
};

/**
 * The one list of assistant-model names a recruiter never sees: the model providers and the model
 * names. Everything below is derived from these two lists.
 */
const MODEL_PROVIDERS = ["Anthropic", "OpenAI", "Google DeepMind"];
const MODEL_NAMES = ["Claude", "ChatGPT", "GPT", "Gemini", "Llama", "Opus", "Sonnet", "Haiku"];

const alternation = (names: readonly string[]) =>
  `(?:${names.map((name) => name.replace(/\s+/g, "\\s+")).join("|")})`;
const PROVIDER = alternation(MODEL_PROVIDERS);
const NAME = alternation(MODEL_NAMES);
// A model id such as "claude-sonnet-5-5".
const MODEL_ID = `\\b${NAME}(?:-[a-z0-9]+(?:\\.\\d+)*)+`;

// A listed name used as a model: written as the name (case kept, so "a sonnet" or "haiku" poems
// are not), and not followed by a surname ("Claude Martin").
const MODEL_SENSE = new RegExp(`\\b${NAME}\\b(?!\\s+(?!${NAME})[A-Z][a-z])`);
// The assistant speaking about itself, and words that make that about a model. A candidate's work
// ("李明在 Anthropic 做 Claude 模型") or a contact called Claude ("我给 Claude 发了邮件") is neither.
const SELF = /\bI\b|\bI['’]m\b|\bme\b|\bmy\b|我/;
const RUNS_ON =
  "(?:\\b(?:run|runs|running|based|built|powered|made)\\s+(?:on|by|with)\\b|基于|底层|背后)";
const ABOUT_A_MODEL = new RegExp(`\\b${PROVIDER}\\b|模型|\\bmodels?\\b|\\bLLM\\b|${RUNS_ON}`, "i");
const OPENS_WITH_RUNS_ON = new RegExp(`^\\s*${RUNS_ON}`, "i");
// The sentence names the assistant model: a model id or versioned name, a self-introduction as the
// model, or the assistant saying it is or runs on a named model. A first name ("Claude Martin")
// or an employer ("works at OpenAI") alone is not.
const NAMES_A_MODEL_ALONE = new RegExp(
  [MODEL_ID, `\\b${NAME}[\\s-]*\\d`, `(?:我是|我叫|\\bI\\s+am|\\bI['’]m)\\s*${NAME}\\b`].join("|"),
  "i",
);
const namesAModel = (sentence: string) =>
  NAMES_A_MODEL_ALONE.test(sentence) ||
  (MODEL_SENSE.test(sentence) &&
    ((SELF.test(sentence) && ABOUT_A_MODEL.test(sentence)) || OPENS_WITH_RUNS_ON.test(sentence)));

// Sentence ends: CJK punctuation, a line break, or ".!?" followed by space or the end (not the
// point inside "5.5").
const SENTENCE_END = /(?<=[。！？\n])|(?<=[.!?])(?=\s|$)/;

const IDENTITY = { zh: "我是 Kruit，你的招聘助手。", en: "I'm Kruit, your recruiting assistant." };

/**
 * Recruiter-visible agent text with every sentence that names the assistant model or its provider
 * replaced by Kruit's own introduction (the maintainer's choice of 2026-12-08: the model is never
 * named to a recruiter, also when asked). The instructions already tell Kruit to answer this way;
 * this is the safety net for a reply that does not. Every pattern comes from the two lists above.
 * The introduction is said once per message. A sentence that names no model (a
 * candidate who works at a model company, a person called Claude) stays as written.
 */
export function hideModelNames(text: string): string {
  if (!text?.split(SENTENCE_END).some(namesAModel)) return text;
  const introductions = new Set([IDENTITY.zh, IDENTITY.en]);
  const introduced = new Set<string>();
  // A Markdown quote line quotes a source, such as a candidate's own profile in a list row, and
  // stays as written (round DD 12-13: a profile line about LLM work became Kruit's introduction).
  return text
    .split(/(?<=\n)/)
    .map((line) => (/^\s*>/.test(line) ? line : hideInLine(line, introductions, introduced)))
    .join("");
}

function hideInLine(text: string, introductions: Set<string>, introduced: Set<string>): string {
  return text
    .split(SENTENCE_END)
    .map((sentence) => {
      const lead = sentence.match(/^\s*/)?.[0] ?? "";
      const trail = sentence.match(/\s*$/)?.[0] ?? "";
      const said = namesAModel(sentence)
        ? /[\u3400-\u9fff]/.test(sentence)
          ? IDENTITY.zh
          : IDENTITY.en
        : sentence.trim();
      if (introductions.has(said)) {
        // Kruit introduces itself once per message, from the reply or from the replacement.
        if (introduced.has(said)) return trail.includes("\n") ? trail : "";
        introduced.add(said);
      }
      return said === sentence.trim() ? sentence : lead + said + trail;
    })
    .join("");
}
