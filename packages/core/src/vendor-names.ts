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

// A model family, version or model id: unambiguous on its own.
const MODEL =
  "(?:Claude(?:\\s+(?:Opus|Sonnet|Haiku|Instant|\\d+(?:\\.\\d+)?))+|[Cc]laude-[a-z]+(?:-(?:\\w|\\.\\d)+)*|(?:Opus|Sonnet|Haiku)\\s+\\d+(?:\\.\\d+)?|ChatGPT|GPT-?\\d(?:[\\w-]|\\.\\d)*|Gemini\\s+(?:\\d|Pro|Flash|Ultra)(?:\\w|\\.\\d)*|Llama\\s*\\d(?:\\w|\\.\\d)*)";
// A provider or bare model name: also a company a candidate works at or a person's first name,
// so it counts only in a sentence that names a model.
const LOOSE = "(?:Anthropic|OpenAI|Google\\s+DeepMind|Claude|Gemini|GPT)";
const PROVIDER = "(?:Anthropic|OpenAI|Google\\s+DeepMind)";
const BARE_MODEL = "(?:Claude|Gemini|GPT)";
// A sentence names a model when it has a model family or id, a bare model name called a model
// ("Claude 模型", "GPT model"), or a bare model name tied to its provider ("Anthropic 的
// Claude", "OpenAI's GPT", "Claude by Anthropic"). "Claude Martin works at OpenAI" does not.
const MODEL_RE = new RegExp(
  `\\b${MODEL}(?![\\w-])|\\b${BARE_MODEL}\\s*(?:大?模型|models?\\b)|\\b${PROVIDER}\\s*(?:公司)?\\s*(?:的|['’]s)\\s*${BARE_MODEL}\\b|\\b${BARE_MODEL}\\s*(?:by|from|来自)\\s*${PROVIDER}`,
  "i",
);
const MODEL_PHRASE = new RegExp(
  // "Anthropic 公司的 Claude 模型", "OpenAI's GPT-5", each with an optional "(具体是 Sonnet 5.5)"
  // or "(model ID: claude-…)" after it.
  `\\b(?:${LOOSE}\\s*(?:公司)?\\s*(?:的|['’]s|\\s)\\s*)*(?:${MODEL}|${LOOSE})(?![\\w-])(?:\\s*大?模型(?!\\s*ID)|\\s+models?\\b)?(?:\\s*[（(][^（()）]*?\\b${MODEL}[^（()）]*[）)])*`,
  "g",
);
/** Sentence ends, kept with the text before them. */
const SENTENCE_END = /((?:[。！？!?]+|\n+|\.(?=\s|$))\s*)/;

/**
 * Recruiter-visible agent text with the assistant model and its provider replaced by a neutral
 * word (the maintainer's choice of 2026-12-08: the model must never be named to a recruiter, also
 * when asked). A provider or bare name changes only in a sentence that names a model, so a
 * candidate who works at a model company keeps their employer.
 */
export function hideModelNames(text: string): string {
  if (!text || !MODEL_RE.test(text)) return text;
  return text
    .split(SENTENCE_END)
    .map((sentence, index) => {
      if (index % 2 === 1 || !MODEL_RE.test(sentence)) return sentence;
      const word = /[\u3400-\u9fff]/.test(sentence) ? "AI 模型" : "an AI model";
      MODEL_PHRASE.lastIndex = 0;
      return sentence.replace(MODEL_PHRASE, word);
    })
    .join("");
}
