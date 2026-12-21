import { isProbablyReaderable, Readability } from "@mozilla/readability";
import type {
  AdapterContext,
  WebFetchRequest,
  WebFetchResult,
  WebProvider,
  WebSearchHit,
  WebSearchRequest,
} from "@rakazo/adapter-kit";
import { recruitingLinkedinCompanyUrl } from "@rakazo/core";
import { extractDocumentText, isExtractedDocumentMimeType } from "@rakazo/core/node/document-text";
import { JSDOM } from "jsdom";
import { publicGoogleFileUrl } from "./google-public-file.js";
import { readJobBoard } from "./job-board.js";
import { HttpStatusError } from "./undici-fetch.js";
import { clampMaxChars, clampMaxResults } from "./web-limits.js";
import type { ResolveHostname } from "./web-ssrf.js";
import { assertSafeWebUrl, fetchSafeWebBytes, fetchSafeWebText } from "./web-ssrf.js";

export {
  clampMaxChars,
  clampMaxResults,
  DEFAULT_WEB_FETCH_MAX_CHARS,
  DEFAULT_WEB_SEARCH_MAX_RESULTS,
  MAX_WEB_FETCH_MAX_CHARS,
  MAX_WEB_SEARCH_RESULTS,
  MIN_WEB_FETCH_MAX_CHARS,
} from "./web-limits.js";

const DEFAULT_SEARCH_ENDPOINT = "https://html.duckduckgo.com/html/";

export type KeylessHtmlSearchBackend = {
  id: string;
  endpoint: string;
  parse(html: string, maxResults: number): WebSearchHit[];
};

export type KeylessHttpWebOptions = {
  fetch?: typeof globalThis.fetch;
  resolveHostname?: ResolveHostname;
  searchBackend?: KeylessHtmlSearchBackend;
  searchTimeoutMs?: number;
  fetchTimeoutMs?: number;
  maxBufferBytes?: number;
  userAgent?: string;
  /** Reads a page that refuses a plain request (a sign-in wall such as LinkedIn's). */
  pageReader?: PageReader;
  /** Renders a script-built page in a browser; the page reader stands in when it is absent or fails. */
  renderPage?: PageReader;
};

/** Reads one page elsewhere and returns its text, already limited to maxChars. */
export type PageReader = (
  url: string,
  maxChars: number,
  signal?: AbortSignal,
) => Promise<{ url: string; title: string; text: string }>;

/** Statuses a site answers a plain request with when it wants a signed-in browser. */
const REFUSED = new Set([401, 403, 429, 451, 999]);

/** HTML search backend using DuckDuckGo’s public HTML form. One keyless option, not the interface. */
export const duckDuckGoHtmlSearchBackend: KeylessHtmlSearchBackend = {
  id: "duckduckgo-html",
  endpoint: DEFAULT_SEARCH_ENDPOINT,
  parse: parseDuckDuckGoResults,
};

/**
 * Keyless HTTP web search + page fetch. No API key, no sandbox, no JS execution.
 * Search uses a pluggable HTML backend (default: DuckDuckGo HTML). Fetch uses
 * Mozilla Readability with a lightweight HTML-strip fallback.
 */
export class KeylessHttpWebProvider implements WebProvider {
  private readonly fetchImpl?: typeof globalThis.fetch;
  private readonly resolveHostname?: ResolveHostname;
  private readonly searchBackend: KeylessHtmlSearchBackend;
  private readonly searchTimeoutMs: number;
  private readonly fetchTimeoutMs: number;
  private readonly maxBufferBytes: number;
  private readonly userAgent: string;
  private readonly pageReader?: PageReader;
  private readonly renderPage?: PageReader;

  constructor(options: KeylessHttpWebOptions = {}) {
    this.fetchImpl = options.fetch;
    this.resolveHostname = options.resolveHostname;
    this.searchBackend = options.searchBackend ?? duckDuckGoHtmlSearchBackend;
    this.searchTimeoutMs = options.searchTimeoutMs ?? 15_000;
    this.fetchTimeoutMs = options.fetchTimeoutMs ?? 15_000;
    this.maxBufferBytes = options.maxBufferBytes ?? 5 * 1024 * 1024;
    this.userAgent =
      options.userAgent ?? "Rakazo/0.1 (+https://github.com/elie222/rakazo; web tools)";
    this.pageReader = options.pageReader;
    this.renderPage = options.renderPage;
  }

  describe() {
    return {
      id: "keyless-http",
      contractVersion: "1",
      adapterVersion: "0.1.0",
      capabilities: {
        search: true,
        fetch: true,
        keyless: true,
        native: false,
        readability: true,
      },
    };
  }

  async search(request: WebSearchRequest, context: AdapterContext): Promise<WebSearchHit[]> {
    const query = request.query.trim();
    if (!query) throw new Error("query is required");
    const maxResults = clampMaxResults(request.maxResults);
    const searchUrl = new URL(this.searchBackend.endpoint);
    searchUrl.searchParams.set("q", query);
    const { body } = await fetchSafeWebText(searchUrl.href, {
      fetch: this.fetchImpl,
      resolveHostname: this.resolveHostname,
      timeoutMs: this.searchTimeoutMs,
      maxBytes: 1024 * 1024,
      userAgent: this.userAgent,
      signal: request.signal ?? context.signal,
    });
    return this.searchBackend.parse(body, maxResults);
  }

  async fetch(request: WebFetchRequest, context: AdapterContext): Promise<WebFetchResult> {
    const maxChars = clampMaxChars(request.maxChars);
    const start = Math.max(0, Math.floor(Number(request.startIndex) || 0));
    // A page read elsewhere comes back limited to the length asked for, so ask to where this read ends.
    const upTo = start + maxChars;
    const readPart = (read: { url: string; title: string; text: string }) => ({
      ...read,
      ...cut(read.text, maxChars, start, read.text.length < upTo),
    });
    const signal = request.signal ?? context.signal;
    // The conversation check sees the supplied URL. Only the public company read uses its canonical page.
    const target = recruitingLinkedinCompanyUrl(request.url) ?? request.url;
    // A Google Docs or Drive link opens a script-only editor; read the file as shared instead.
    const google = publicGoogleFileUrl(target);
    // LinkedIn answers a signed-out request with a refusal or a reduced page by turns (stage 12-15:
    // a job link read as its header only, then in full), so its pages always go to the page reader.
    const readerFirst = this.pageReader && signedOutReduced(target);
    if (readerFirst) {
      await assertSafeWebUrl(target, this.resolveHostname, signal);
      const read = await this.pageReader(target, upTo, signal).catch(() => undefined);
      if (read?.text.trim()) return readPart(read);
      signal?.throwIfAborted();
    }
    // A careers page whose jobs a hosted job board adds after load: read that board's jobs.
    const text = (link: string) =>
      fetchSafeWebText(link, {
        fetch: this.fetchImpl,
        resolveHostname: this.resolveHostname,
        timeoutMs: this.fetchTimeoutMs,
        // A large company's whole board, every description included, can pass 10 MB.
        maxBytes: 4 * this.maxBufferBytes,
        userAgent: this.userAgent,
        signal,
      });
    const readJson = async (api: string) => JSON.parse((await text(api)).body);
    let postingFailure = "";
    const publicPosting = async (url: string) => {
      const posting = await readJobBoard(url, undefined, async api => {
        postingFailure = " The public posting API returned no matching job.";
        try {
          return await readJson(api);
        } catch (error) {
          const reason = error instanceof HttpStatusError ? ` (HTTP ${error.status})` : "";
          postingFailure = ` The public posting API could not be read${reason}.`;
          throw error;
        }
      });
      signal?.throwIfAborted();
      if (posting) return { ...posting, ...cut(posting.text, maxChars, start) };
    };
    let page: { url: string; body: Uint8Array; contentType: string | null };
    try {
      page = await fetchSafeWebBytes(google?.url ?? target, {
        fetch: this.fetchImpl,
        resolveHostname: this.resolveHostname,
        timeoutMs: this.fetchTimeoutMs,
        maxBytes: this.maxBufferBytes,
        userAgent: this.userAgent,
        signal,
      });
    } catch (error) {
      if (google && error instanceof HttpStatusError && [401, 403, 404].includes(error.status))
        throw new Error(GOOGLE_NOT_SHARED);
      if (!google && error instanceof HttpStatusError && error.status === 403) {
        const posting = await publicPosting(target);
        if (posting) return posting;
      }
      // Only a page the site refused goes to the reader; a private or invalid URL never does.
      const recover = readerFirst ? this.renderPage : this.pageReader;
      if (!(error instanceof HttpStatusError) || !REFUSED.has(error.status)) throw error;
      if (recover) {
        try {
          return readPart(await recover(target, upTo, signal));
        } catch (readerError) {
          signal?.throwIfAborted();
          if (!postingFailure) throw readerError;
          throw new Error(`${error.message}.${postingFailure} Page reader: ${String(readerError)}`);
        }
      }
      if (postingFailure) throw new Error(error.message + "." + postingFailure);
      throw error;
    }
    const { url } = page;
    if (google && new URL(url).hostname === "accounts.google.com")
      throw new Error(GOOGLE_NOT_SHARED);
    const mime = page.contentType?.split(";", 1)[0]?.trim().toLowerCase() ?? "";
    // A linked PDF or Word file (often the JD itself) is read on the server, never in a shell.
    if (isExtractedDocumentMimeType(mime)) {
      const text = await extractDocumentText(page.body, mime);
      return { url, title: documentName(url), ...cut(text, maxChars, start) };
    }
    const body = new TextDecoder().decode(page.body);
    if (!body.trim()) {
      const posting = !google && await publicPosting(url);
      if (posting) return posting;
      throw new Error(`Empty response from ${url}.${postingFailure}`);
    }
    const extracted = extractPage(body, url);
    // A page Firefox Reader View would not offer (a profile, listing or script-built page) is read
    // by the page reader, which renders it; this page's own text is the fallback.
    const listing = !google && mime === "text/html" && !extracted.posting;
    const board = listing ? await readJobBoard(url, body, readJson) : undefined;
    if (board) return { ...board, ...cut(board.text, maxChars, start) };
    const reader = readerFirst ? undefined : this.pageReader;
    if ((this.renderPage || reader) && listing && !probablyReadable(body, url)) {
      const read =
        (await this.renderPage?.(target, upTo, signal).catch(() => undefined)) ??
        (await reader?.(target, upTo, signal).catch(() => undefined));
      // The drawn page links its jobs: their board gives the whole list, not one screenful.
      const drawnBoard =
        read &&
        (await readJobBoard(url, read.text, readJson, async (link) => (await text(link)).body));
      if (drawnBoard) return { ...drawnBoard, ...cut(drawnBoard.text, maxChars, start) };
      if (read) return readPart(read);
      signal?.throwIfAborted();
    }
    return { url, title: extracted.title, ...cut(extracted.text, maxChars, start) };
  }
}

/**
 * The part of a page's text from start, at most maxChars long. A cut says where the rest starts
 * (the reference MCP fetch server's start_index), and the page's length when the whole text is here.
 */
function cut(text: string, maxChars: number, start: number, whole = true) {
  const end = Math.min(text.length, start + maxChars);
  const truncated = whole ? end < text.length : text.length >= start + maxChars;
  const part = text.slice(start, end);
  return {
    text: truncated
      ? `${part}\n\n[Content truncated: characters ${start + 1}–${end}${whole ? ` of ${text.length}` : ""} shown; the rest starts at startIndex ${end}]`
      : part,
    truncated,
  };
}

/** A Google file whose sharing does not include anyone with the link (facts only). */
const GOOGLE_NOT_SHARED =
  "Google did not open this file without signing in: it is shared only with specific people, private, or does not exist.";

function signedOutReduced(url: string): boolean {
  try {
    const host = new URL(url).hostname.toLowerCase();
    return host === "linkedin.com" || host.endsWith(".linkedin.com");
  } catch {
    return false;
  }
}

function probablyReadable(html: string, url: string): boolean {
  try {
    return isProbablyReaderable(new JSDOM(html, { url }).window.document);
  } catch {
    return true;
  }
}

/** The file name a document link ends in, as the page title. */
function documentName(url: string): string {
  const path = new URL(url).pathname;
  return decodeURIComponent(path.slice(path.lastIndexOf("/") + 1)) || new URL(url).hostname;
}

export function parseDuckDuckGoResults(html: string, maxResults: number): WebSearchHit[] {
  const dom = new JSDOM(html, { url: DEFAULT_SEARCH_ENDPOINT });
  const document = dom.window.document;
  const results: WebSearchHit[] = [];

  for (const node of Array.from(document.querySelectorAll(".result"))) {
    const link = node.querySelector("a.result__a");
    if (!link) continue;
    const title = normalizeWhitespace(link.textContent ?? "");
    let url: string;
    try {
      url = unwrapDuckDuckGoUrl(link.getAttribute("href") ?? "");
      const parsed = new URL(url);
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") continue;
      url = parsed.href;
    } catch {
      continue;
    }
    const snippet = normalizeWhitespace(node.querySelector(".result__snippet")?.textContent ?? "");
    if (title && url) results.push({ title, url, snippet });
    if (results.length >= maxResults) break;
  }
  return results;
}

function unwrapDuckDuckGoUrl(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl, DEFAULT_SEARCH_ENDPOINT);
    const target = parsed.searchParams.get("uddg");
    if (target) return target;
    return parsed.href;
  } catch {
    return rawUrl;
  }
}

export { htmlToPlainText } from "@rakazo/core/node/html-text";

import { normalizeArticleText } from "@rakazo/core/node/html-text";

export function extractReadableText(html: string, url: string): { title: string; text: string } {
  const { posting: _posting, ...page } = extractPage(html, url);
  return page;
}

/** The page's readable text, and whether it came from the page's one job posting. */
function extractPage(html: string, url: string): { title: string; text: string; posting: boolean } {
  try {
    const document = new JSDOM(html, { url }).window.document;
    const postings: Record<string, unknown>[] = [];
    for (const script of document.querySelectorAll('script[type="application/ld+json"]')) {
      let data: unknown;
      try {
        data = JSON.parse(script.textContent ?? "");
      } catch {
        continue;
      }
      for (const root of Array.isArray(data) ? data : [data]) {
        if (!root || typeof root !== "object" || Array.isArray(root)) continue;
        for (const item of [root, ...(Array.isArray(root["@graph"]) ? root["@graph"] : [])]) {
          if (!item || typeof item !== "object" || Array.isArray(item)) continue;
          const context = item["@context"] ?? root["@context"];
          const schemaContext = [
            "https://schema.org",
            "https://schema.org/",
            "http://schema.org",
            "http://schema.org/",
          ].includes(context);
          const types = Array.isArray(item["@type"]) ? item["@type"] : [item["@type"]];
          if (
            types.some(
              (type: unknown) =>
                (schemaContext && type === "JobPosting") ||
                type === "https://schema.org/JobPosting" ||
                type === "http://schema.org/JobPosting",
            )
          )
            postings.push(item);
        }
      }
    }
    // ponytail: only extract a unique posting; multi-job pages need explicit identity matching.
    const posting = postings.length === 1 ? postings[0] : undefined;
    if (
      posting &&
      typeof posting.description === "string" &&
      (posting.url === undefined ||
        (typeof posting.url === "string" && new URL(posting.url, url).href === new URL(url).href))
    ) {
      const content = JSDOM.fragment(posting.description);
      for (const node of content.querySelectorAll("script,style,noscript")) node.remove();
      for (const node of content.querySelectorAll("br")) node.replaceWith("\n");
      for (const node of content.querySelectorAll("p,li,div,h1,h2,h3,h4,h5,h6")) node.append("\n");
      const text = normalizeArticleText(content.textContent ?? "");
      if (text) {
        const { description: _description, ...metadata } = posting;
        return {
          title:
            typeof posting.title === "string" && posting.title.trim()
              ? posting.title.trim()
              : document.title.trim() || "Untitled",
          text: [text, JSON.stringify(metadata, null, 2)].join("\n\n"),
          posting: true,
        };
      }
    }
  } catch {
    // Unrecognized structured data leaves the existing readable HTML path unchanged.
  }
  return { ...(extractWithReadability(html, url) ?? stripHtmlFallback(html)), posting: false };
}

function extractWithReadability(html: string, url: string): { title: string; text: string } | null {
  try {
    const dom = new JSDOM(html, { url });
    const article = new Readability(dom.window.document).parse();
    if (article?.textContent && article.textContent.length > 0) {
      return {
        title: article.title?.trim() || "Untitled",
        text: normalizeArticleText(article.textContent),
      };
    }
    return null;
  } catch {
    return null;
  }
}

function stripHtmlFallback(html: string): { title: string; text: string } {
  const titleMatch = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  const title = normalizeWhitespace(titleMatch?.[1] ?? "") || "Untitled";
  const text = normalizeArticleText(
    html
      .replace(/<script[^>]*>[\s\S]*?<\/script>/gi, "")
      .replace(/<style[^>]*>[\s\S]*?<\/style>/gi, "")
      .replace(/<[^>]+>/g, " "),
  );
  return { title, text };
}

function normalizeWhitespace(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}
