import type { AdapterContext } from "@rakazo/adapter-kit";
import { DOCX_MIME_TYPE } from "@rakazo/contracts";
import * as documentText from "@rakazo/core/node/document-text";
import { describe, expect, it, vi } from "vitest";
import { readerPage } from "./exa/exa-page-reader.js";
import { FakeWebProvider } from "./fake-web.js";
import { readJobBoard } from "./job-board.js";
import {
  extractReadableText,
  KeylessHttpWebProvider,
  parseDuckDuckGoResults,
} from "./keyless-http-web.js";
import { clampMaxChars, clampMaxResults } from "./web-limits.js";
import { createWebProvider, resolveWebProviderKind } from "./web-provider-factory.js";
import { webFetchFromTool, webSearchFromTool } from "./web-tools.js";

const ctx: AdapterContext = {
  operationId: "1",
  traceId: "1",
  spaceId: "w",
  userId: "u",
  signal: new AbortController().signal,
};

const publicResolver = async () => [{ address: "203.0.113.10", family: 4 as const }];
const jobPosting = {
  "@context": "https://schema.org",
  "@type": "JobPosting",
  title: "Example infrastructure engineer",
  description:
    "<h2>The Role</h2><p>Build data systems &amp; geometry tools.</p><h2>What You’ll Bring</h2><ul><li>5+ years of software experience.</li><li>Python required; React/TypeScript is a major plus.</li></ul><h2>Bonus Points</h2><p>Robotics experience.</p>",
  directApply: true,
  identifier: { "@type": "PropertyValue", name: "Example", value: "example-job" },
  datePosted: "2026-10-01",
  hiringOrganization: { "@type": "Organization", name: "Example" },
  jobLocation: {
    "@type": "Place",
    address: { "@type": "PostalAddress", addressLocality: "Example City" },
  },
  employmentType: "FULL_TIME",
  baseSalary: { "@type": "MonetaryAmount", currency: "USD", value: 100000 },
};
const jobHtml = (
  data: unknown,
  body = "<noscript>Enable JavaScript to view this page.</noscript>",
) =>
  `<html><head><title>Job landing</title><script type="application/ld+json">${JSON.stringify(data).replaceAll("<", "\\u003c")}</script></head><body>${body}</body></html>`;

describe("web provider factory", () => {
  it("defaults to keyless-http", () => {
    expect(resolveWebProviderKind({})).toBe("keyless-http");
    expect(createWebProvider().describe().id).toBe("keyless-http");
    expect(createWebProvider("fake").describe().id).toBe("fake");
  });
});

describe("keyless HTTP web provider", () => {
  it("searches via the HTML backend without a vendor API key", async () => {
    const html = `
      <div class="result">
        <a class="result__a" href="https://duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.test%2Fa">Alpha</a>
        <a class="result__snippet">Snippet A</a>
      </div>
      <div class="result">
        <a class="result__a" href="https://example.test/b">Beta</a>
        <div class="result__snippet">Snippet B</div>
      </div>
    `;
    const fetchMock: typeof fetch = async () =>
      new Response(html, { status: 200, headers: { "content-type": "text/html" } });
    const provider = new KeylessHttpWebProvider({
      fetch: fetchMock,
      resolveHostname: publicResolver,
    });
    const results = await provider.search({ query: "alpha", maxResults: 5 }, ctx);
    expect(results).toEqual([
      { title: "Alpha", url: "https://example.test/a", snippet: "Snippet A" },
      { title: "Beta", url: "https://example.test/b", snippet: "Snippet B" },
    ]);
  });

  it("fetches readable page text with truncation", async () => {
    const long = "word ".repeat(100);
    const html = `<html><head><title>Doc</title></head><body><article><p>${long}</p></article></body></html>`;
    const fetchMock: typeof fetch = async () =>
      new Response(html, { status: 200, headers: { "content-type": "text/html" } });
    const provider = new KeylessHttpWebProvider({
      fetch: fetchMock,
      resolveHostname: publicResolver,
    });
    const result = await provider.fetch({ url: "https://example.test/doc", maxChars: 120 }, ctx);
    expect(result.title).toBeTruthy();
    expect(result.url).toBe("https://example.test/doc");
    expect(result.truncated).toBe(true);
    // The cut says how much is left, so a longer read can be asked for (maxChars up to 50,000).
    expect(result.text).toMatch(
      /\n\n\[Content truncated: characters 1–120 of \d{3} shown; the rest starts at startIndex 120\]$/,
    );
  });

  // Prod 12-15: Datadog's 403-job list (57,054 characters) passed the 50,000 a read holds, and Kruit
  // could not see the engineering teams listed last. A read goes on where the last one stopped, as
  // the reference MCP fetch server's start_index does.
  it("reads a long page on from where the last read stopped", async () => {
    const long = Array.from({ length: 60 }, (_, i) => `word${i}`).join(" ");
    const html = `<html><head><title>Doc</title></head><body><article><p>${long}</p></article></body></html>`;
    const provider = new KeylessHttpWebProvider({
      fetch: async () =>
        new Response(html, { status: 200, headers: { "content-type": "text/html" } }),
      resolveHostname: publicResolver,
    });
    const first = await provider.fetch({ url: "https://example.test/doc", maxChars: 100 }, ctx);
    const total = /of (\d+) shown/.exec(first.text)?.[1];
    expect(first.text).toMatch(
      /\[Content truncated: characters 1–100 of \d+ shown; the rest starts at startIndex 100\]$/,
    );
    const next = await provider.fetch(
      { url: "https://example.test/doc", maxChars: 100, startIndex: 100 },
      ctx,
    );
    expect(next.text.slice(0, 100)).not.toBe(first.text.slice(0, 100));
    expect(next.text).toMatch(
      /\[Content truncated: characters 101–200 of \d+ shown; the rest starts at startIndex 200\]$/,
    );
    const last = await provider.fetch(
      { url: "https://example.test/doc", maxChars: 1000, startIndex: 300 },
      ctx,
    );
    expect(last).toMatchObject({ truncated: false });
    expect(last.text).toMatch(/word59$/);
    expect(Number(total)).toBe(300 + last.text.length);
  });

  // A JD link is often the PDF or Word file itself; without a shell the server reads its text.
  it.each([
    [
      "application/pdf",
      "https://example.test/jobs/Staff%20ML%20Engineer.pdf",
      "Staff ML Engineer.pdf",
    ],
    [DOCX_MIME_TYPE, "https://example.test/files/jd.docx?download=1", "jd.docx"],
  ])("reads the text of a linked %s document", async (mime, url, title) => {
    const bytes = new Uint8Array([1, 2, 3]);
    const extract = vi
      .spyOn(documentText, "extractDocumentText")
      .mockResolvedValue("Staff ML Engineer\nAustin, on site");
    try {
      const provider = new KeylessHttpWebProvider({
        fetch: async () =>
          new Response(bytes, {
            status: 200,
            headers: { "content-type": `${mime}; charset=binary` },
          }),
        resolveHostname: publicResolver,
      });
      const result = await provider.fetch({ url, maxChars: 8000 }, ctx);
      expect(extract).toHaveBeenCalledWith(bytes, mime);
      expect(result).toMatchObject({
        title,
        text: "Staff ML Engineer\nAustin, on site",
        truncated: false,
      });
    } finally {
      extract.mockRestore();
    }
  });

  it("reads a page the site refuses through the page reader, and only that page", async () => {
    const refused: typeof fetch = async () => new Response("", { status: 403 });
    const reads: string[] = [];
    const provider = new KeylessHttpWebProvider({
      fetch: refused,
      resolveHostname: publicResolver,
      pageReader: async (url) => {
        reads.push(url);
        return { url, title: "Example Person", text: "# Example Person\nStaff engineer" };
      },
    });
    const result = await provider.fetch({ url: "https://www.linkedin.com/in/example" }, ctx);
    expect(result).toMatchObject({ title: "Example Person", truncated: false });
    expect(result.text).toContain("Staff engineer");
    // A private address is refused before any request and never reaches the reader.
    const privateHost = new KeylessHttpWebProvider({
      fetch: refused,
      resolveHostname: async () => [{ address: "10.0.0.1", family: 4 as const }],
      pageReader: async (url) => {
        reads.push(url);
        return { url, title: "", text: "x" };
      },
    });
    await expect(privateHost.fetch({ url: "https://internal.test/" }, ctx)).rejects.toThrow();
    await expect(
      privateHost.fetch({ url: "https://www.linkedin.com/company/example/home/" }, ctx),
    ).rejects.toThrow("private address");
    await expect(
      provider.fetch({ url: "https://user@www.linkedin.com/in/example" }, ctx),
    ).rejects.toThrow("credentials");
    const missing = new KeylessHttpWebProvider({
      fetch: async () => new Response("", { status: 404 }),
      resolveHostname: publicResolver,
      pageReader: async (url) => {
        reads.push(url);
        return { url, title: "", text: "x" };
      },
    });
    await expect(missing.fetch({ url: "https://example.test/gone" }, ctx)).rejects.toThrow(
      "HTTP 404",
    );
    expect(reads).toEqual(["https://www.linkedin.com/in/example"]);
  });

  it("reads a LinkedIn page through the page reader even when LinkedIn answers with a reduced page", async () => {
    // Stage 12-15: one fetch of a job link got 200 with only its header, the next 429 and the full post.
    const reduced = `<html><head><title>Affirm hiring</title></head><body><main><h1>Software Engineer II</h1><p>Affirm · Salt Lake City, UT</p><p>${"Similar jobs. ".repeat(40)}</p></main></body></html>`;
    const fetched: string[] = [];
    const provider = new KeylessHttpWebProvider({
      fetch: async (input) => {
        fetched.push(String(input));
        return new Response(reduced, { headers: { "content-type": "text/html" } });
      },
      resolveHostname: publicResolver,
      pageReader: async (url) => ({
        url,
        title: "Software Engineer II",
        text: "Minimum qualifications: 1.5+ years",
      }),
    });
    const result = await provider.fetch({ url: "https://www.linkedin.com/jobs/view/123" }, ctx);
    expect(result.text).toContain("Minimum qualifications");
    expect(fetched).toEqual([]);
    // When the reader fails, the page's own text still comes back.
    const fallback = new KeylessHttpWebProvider({
      fetch: async () => new Response(reduced, { headers: { "content-type": "text/html" } }),
      resolveHostname: publicResolver,
      pageReader: async () => {
        throw new Error("reader down");
      },
    });
    expect(
      (await fallback.fetch({ url: "https://linkedin.com/jobs/view/123" }, ctx)).text,
    ).toContain("Salt Lake City");
  });

  it("opens only company home links at the canonical page and keeps the requested slice", async () => {
    const pageReader = vi.fn(async (url: string) => ({
      url,
      title: "Example",
      text: "Title: Profile",
    }));
    const provider = new KeylessHttpWebProvider({ resolveHostname: publicResolver, pageReader });
    const supplied = "https://uk.linkedin.com/company/Example-Co/home/?trk=share";
    const company = "https://www.linkedin.com/company/example-co";
    const request = { url: supplied, startIndex: 7, maxChars: 100 };
    expect(await webFetchFromTool(provider, ctx, request)).toMatchObject({
      url: company,
      text: "Profile",
    });
    expect(pageReader).toHaveBeenCalledWith(company, 107, ctx.signal);
    expect(request.url).toBe(supplied);
    for (const url of [
      "https://linkedin.com/in/Example/?ref=1",
      "https://linkedin.com/jobs/view/123?ref=1",
    ]) {
      expect(await webFetchFromTool(provider, ctx, { url })).toMatchObject({ url });
    }
  });

  it("does not repeat a failed reader on a refusal or a short direct page", async () => {
    const supplied = "https://linkedin.com/company/Example-Co/home/";
    const company = "https://www.linkedin.com/company/example-co";
    const pageReader = vi.fn(async () => {
      throw new Error("reader unavailable");
    });
    const direct = vi.fn(async (_input: RequestInfo | URL) => new Response("", { status: 403 }));
    const provider = new KeylessHttpWebProvider({
      fetch: direct,
      resolveHostname: publicResolver,
      pageReader,
    });
    await expect(provider.fetch({ url: supplied }, ctx)).rejects.toThrow("HTTP 403");
    expect(pageReader).toHaveBeenCalledTimes(1);
    expect(direct.mock.calls[0]![0]).toBe(company);
    direct.mockResolvedValueOnce(
      new Response("<html><body>Public description</body></html>", {
        headers: { "content-type": "text/html" },
      }),
    );
    expect((await provider.fetch({ url: supplied }, ctx)).text).toContain("Public description");
    expect(pageReader).toHaveBeenCalledTimes(2);
    const rendered = new KeylessHttpWebProvider({
      fetch: direct,
      resolveHostname: publicResolver,
      pageReader,
      renderPage: async (url) => ({ url, text: "Rendered company page", title: "Example" }),
    });
    expect(await rendered.fetch({ url: supplied }, ctx)).toMatchObject({
      url: company,
      text: "Rendered company page",
    });
    expect(pageReader).toHaveBeenCalledTimes(3);
  });

  it("reads a profile or listing page through the page reader, its own text as the fallback", async () => {
    const listing = `<html><head><title>Example</title></head><body><nav>Block user</nav><ul><li>repo-a</li></ul></body></html>`;
    const page: typeof fetch = async () =>
      new Response(listing, { headers: { "content-type": "text/html" } });
    const reads: string[] = [];
    const reader = new KeylessHttpWebProvider({
      fetch: page,
      resolveHostname: publicResolver,
      pageReader: async (url) => {
        reads.push(url);
        return { url, title: "Example Person", text: "# Example Person\n- Public repos: 13" };
      },
    });
    const read = await reader.fetch({ url: "https://github.com/example" }, ctx);
    expect(read.text).toContain("Public repos: 13");
    const failing = new KeylessHttpWebProvider({
      fetch: page,
      resolveHostname: publicResolver,
      pageReader: async () => {
        throw new Error("reader down");
      },
    });
    expect((await failing.fetch({ url: "https://github.com/example" }, ctx)).text).toContain(
      "repo-a",
    );
    expect(reads).toEqual(["https://github.com/example"]);
  });

  it("renders a script-built page in the browser first, the page reader standing in when it fails", async () => {
    // Prod 12-15: a careers page whose jobs a script adds read as an empty page through both readers.
    const shell = `<html><head><title>Careers</title></head><body><nav>Jobs</nav><div id="app"></div></body></html>`;
    const page: typeof fetch = async () =>
      new Response(shell, { headers: { "content-type": "text/html" } });
    const used: string[] = [];
    const provider = (
      renderPage: () => Promise<never | { url: string; title: string; text: string }>,
    ) =>
      new KeylessHttpWebProvider({
        fetch: page,
        resolveHostname: publicResolver,
        renderPage: async () => {
          used.push("render");
          return renderPage();
        },
        pageReader: async (url) => {
          used.push("reader");
          return { url, title: "Careers", text: "reader text" };
        },
      });
    const rendered = await provider(async () => ({
      url: "https://example.test/careers",
      title: "Careers",
      text: "382 jobs available\nSales Engineer",
    })).fetch({ url: "https://example.test/careers" }, ctx);
    expect(rendered.text).toContain("Sales Engineer");
    expect(used).toEqual(["render"]);
    const fallback = await provider(async () => {
      throw new Error("renderer down");
    }).fetch({ url: "https://example.test/careers" }, ctx);
    expect(fallback.text).toBe("reader text");
    expect(used).toEqual(["render", "render", "reader"]);
  });

  it("reads a Google Docs link as its shared text export, and says when it is not shared", async () => {
    const asked: string[] = [];
    const google =
      (status: number, location?: string): typeof fetch =>
      async (input) => {
        const url = String(input);
        asked.push(url);
        if (url.startsWith("https://accounts.google.com/"))
          return new Response("<html>Sign in</html>", { headers: { "content-type": "text/html" } });
        if (location) return new Response("", { status: 302, headers: { location } });
        return status === 200
          ? new Response("Riley Example\nStaff engineer", {
              headers: { "content-type": "text/plain; charset=utf-8" },
            })
          : new Response("", { status });
      };
    const doc = "https://docs.google.com/document/d/abc123/edit?usp=sharing";
    const shared = new KeylessHttpWebProvider({
      fetch: google(200),
      resolveHostname: publicResolver,
    });
    expect((await shared.fetch({ url: doc }, ctx)).text).toContain("Staff engineer");
    expect(asked).toEqual(["https://docs.google.com/document/d/abc123/export?format=txt"]);
    for (const answer of [
      google(401),
      google(404),
      google(302, "https://accounts.google.com/ServiceLogin?continue=x"),
    ]) {
      const closed = new KeylessHttpWebProvider({ fetch: answer, resolveHostname: publicResolver });
      await expect(closed.fetch({ url: doc }, ctx)).rejects.toThrow("without signing in");
    }
  });

  it("parses the page reader's answer and its errors", () => {
    const ok = `event: message\ndata: ${JSON.stringify({ result: { content: [{ type: "text", text: "# Example Person\nURL: https://www.linkedin.com/in/example/\n\nStaff engineer" }] } })}`;
    expect(readerPage(ok, "https://www.linkedin.com/in/example")).toMatchObject({
      title: "Example Person",
      url: "https://www.linkedin.com/in/example/",
    });
    const missing = JSON.stringify({
      result: {
        isError: true,
        content: [{ type: "text", text: "Error fetching URL(s): ENTITY_NOT_FOUND" }],
      },
    });
    expect(() => readerPage(missing, "https://www.linkedin.com/in/none")).toThrow(
      "ENTITY_NOT_FOUND",
    );
  });

  it("falls back to HTML strip when Readability finds nothing", () => {
    const extracted = extractReadableText(
      "<html><title>Plain</title><body><div>just text here</div></body></html>",
      "https://example.test/",
    );
    expect(extracted.title).toBe("Plain");
    expect(extracted.text).toContain("just text here");
  });

  it("reads a unique standard JobPosting description and preserves its actual metadata", async () => {
    const fetchMock: typeof fetch = async () => new Response(jobHtml(jobPosting), { status: 200 });
    const provider = new KeylessHttpWebProvider({
      fetch: fetchMock,
      resolveHostname: publicResolver,
    });
    const result = await provider.fetch({ url: "https://example.test/job", maxChars: 8000 }, ctx);
    expect(result).toMatchObject({
      url: "https://example.test/job",
      title: jobPosting.title,
      truncated: false,
    });
    expect(result.text).toContain("The Role\nBuild data systems & geometry tools.");
    expect(result.text).toContain("5+ years of software experience.");
    expect(result.text).toContain("Python required; React/TypeScript is a major plus.");
    expect(result.text).toContain("Bonus Points\nRobotics experience.");
    const { description: _description, ...metadata } = jobPosting;
    expect(result.text).toContain(JSON.stringify(metadata, null, 2));
    expect(result.text).not.toContain("Enable JavaScript");
  });

  it.each([
    ["array", [jobPosting]],
    [
      "graph",
      {
        "@context": "https://schema.org",
        "@graph": [
          { "@type": "Organization", name: "Example" },
          { ...jobPosting, "@context": undefined, "@type": ["Thing", "JobPosting"] },
        ],
      },
    ],
    [
      "fully qualified type",
      { ...jobPosting, "@context": undefined, "@type": "https://schema.org/JobPosting" },
    ],
    ["matching relative URL", { ...jobPosting, url: "/job?source=example" }],
  ])("reads the standard %s shape without executing scripts", (_shape, data) => {
    const html = jobHtml(data).replace(
      "<head>",
      '<head><script type="application/ld+json">{broken</script>',
    );
    const extracted = extractReadableText(html, "https://example.test/job?source=example");
    expect(extracted.title).toBe(jobPosting.title);
    expect(extracted.text).toContain("5+ years of software experience.");
  });

  it("parses description HTML without running or retaining script content", () => {
    const extracted = extractReadableText(
      jobHtml({
        ...jobPosting,
        description: `${jobPosting.description}<script>document.body.textContent = "must not execute"</script><style>body { display: none; }</style>`,
      }),
      "https://example.test/job",
    );
    expect(extracted.text).toContain("React/TypeScript is a major plus.");
    expect(extracted.text).not.toContain("must not execute");
    expect(extracted.text).not.toContain("display: none");
  });

  it.each([
    ["multiple postings", [jobPosting, { ...jobPosting, title: "Another job" }]],
    ["a different URL", { ...jobPosting, url: "https://example.test/another-job" }],
    ["a different query", { ...jobPosting, url: "https://example.test/job?other=job" }],
    ["an invalid URL", { ...jobPosting, url: "http://[" }],
    ["another vocabulary", { ...jobPosting, "@context": "https://example.test/vocabulary" }],
  ])("leaves %s on the existing HTML path", (_reason, data) => {
    const extracted = extractReadableText(jobHtml(data), "https://example.test/job");
    expect(extracted.title).toBe("Job landing");
    expect(extracted.text).toContain("Enable JavaScript");
    expect(extracted.text).not.toContain("5+ years");
  });

  it("reads a unique matching JobPosting even when a div shell looks readable", () => {
    const extracted = extractReadableText(
      jobHtml(jobPosting, "<div>Enable JavaScript to view this page.</div>"),
      "https://example.test/job",
    );
    expect(extracted.title).toBe(jobPosting.title);
    expect(extracted.text).toContain("5+ years of software experience.");
    expect(extracted.text).not.toContain("Enable JavaScript");
  });

  it("prefers a matching structured job description and metadata over generic page text", () => {
    const article = `<article><h1>Visible article</h1><p>${"Actual page text. ".repeat(100)}</p></article>`;
    const extracted = extractReadableText(jobHtml(jobPosting, article), "https://example.test/job");
    expect(extracted.title).toBe(jobPosting.title);
    expect(extracted.text).toContain("5+ years of software experience.");
    expect(extracted.text).toContain('"addressLocality": "Example City"');
    expect(extracted.text).not.toContain("Actual page text.");
  });

  it.each([
    ["ordinary articles", { "@context": "https://schema.org", "@type": "Article" }],
    ["an unmatched job URL", { ...jobPosting, url: "https://example.test/another-job" }],
  ])("keeps the existing Readability path for %s", (_reason, data) => {
    const article = `<article><h1>Visible article</h1><p>${"Actual page text. ".repeat(100)}</p></article>`;
    const extracted = extractReadableText(jobHtml(data, article), "https://example.test/job");
    expect(extracted.text).toContain("Actual page text.");
    expect(extracted.text).not.toContain("5+ years");
  });

  it("applies the existing fetch truncation to structured job text", async () => {
    const provider = new KeylessHttpWebProvider({
      fetch: async () => new Response(jobHtml(jobPosting), { status: 200 }),
      resolveHostname: publicResolver,
    });
    const result = await provider.fetch({ url: "https://example.test/job", maxChars: 100 }, ctx);
    expect(result.title).toBe(jobPosting.title);
    expect(result.truncated).toBe(true);
    expect(result.text).toContain("The Role");
    expect(result.text).toMatch(
      /^[\s\S]{100}\n\n\[Content truncated: characters 1–100 of \d+ shown; the rest starts at startIndex 100\]$/,
    );
  });

  it("parses HTML search results with a cap", () => {
    const html = Array.from({ length: 12 }, (_, i) => {
      return `<div class="result"><a class="result__a" href="https://example.test/${i}">T${i}</a><div class="result__snippet">S${i}</div></div>`;
    }).join("");
    expect(parseDuckDuckGoResults(html, 3)).toHaveLength(3);
  });
});

describe("web tool apply with fake provider", () => {
  it("returns injected search and fetch results", async () => {
    const fake = new FakeWebProvider();
    fake.searchHits = [
      { title: "One", url: "https://example.test/1", snippet: "s1" },
      { title: "Two", url: "https://example.test/2", snippet: "s2" },
    ];
    fake.fetchResult = {
      url: "https://example.test/1",
      title: "One",
      text: "Body text",
      truncated: false,
    };

    await expect(webSearchFromTool(fake, ctx, { query: "q", maxResults: 1 })).resolves.toEqual({
      results: [{ title: "One", url: "https://example.test/1", snippet: "s1" }],
    });
    expect(fake.lastSearch?.query).toBe("q");

    await expect(
      webFetchFromTool(fake, ctx, { url: "https://example.test/1", maxChars: 100 }),
    ).resolves.toEqual({
      url: "https://example.test/1",
      title: "One",
      text: "Body text",
      truncated: false,
    });
  });

  it("surfaces provider errors as tool errors", async () => {
    const fake = new FakeWebProvider();
    fake.searchError = new Error("boom");
    await expect(webSearchFromTool(fake, ctx, { query: "q" })).resolves.toEqual({
      error: "boom",
    });
  });
});

describe("web tool clamps", () => {
  it("clamps maxResults and maxChars", () => {
    expect(clampMaxResults(undefined)).toBe(5);
    expect(clampMaxResults(100)).toBe(10);
    expect(clampMaxResults(0)).toBe(1);
    expect(clampMaxChars(undefined)).toBe(8_000);
    expect(clampMaxChars(10)).toBe(100);
    expect(clampMaxChars(999_999)).toBe(50_000);
  });
});

describe("hosted job boards", () => {
  // Prod 12-15: a careers page whose jobs an Ashby embed adds after load read as an empty page.
  const ashby = {
    jobs: [
      {
        id: "j1",
        title: "AI Research Engineer",
        location: "Mountain View",
        descriptionPlain: "Train video models.",
      },
      {
        id: "j2",
        title: "Chief of Staff",
        location: "Mountain View",
        descriptionPlain: "Run operations.",
      },
    ],
  };
  const embedPage = '<html><body><h1>Careers</h1><div id="ashby_embed"></div></body></html>';
  const readJson = vi.fn(async (url: string) => {
    if (url.startsWith("https://api.ashbyhq.com/posting-api/job-board/example?")) return ashby;
    throw new Error("404");
  });

  it.each([
    [200, "https://jobs.ashbyhq.com/example/j1/application"],
    [403, "https://jobs.ashbyhq.com/example/j1/application"],
    [200, "https://example.ai/careers?ashby_jid=j1"],
    [403, "https://example.ai/careers?ashby_jid=j1"],
  ] as const)("reads the exact public posting on an empty response (%i %s)", async (status, url) => {
    const calls: string[] = [];
    const provider = new KeylessHttpWebProvider({
      resolveHostname: publicResolver,
      fetch: async (input) => {
        calls.push(String(input));
        if (String(input) === url) return new Response("", { status });
        return Response.json(ashby);
      },
    });
    const result = await provider.fetch({ url }, ctx);
    expect(calls).toEqual([
      url,
      "https://api.ashbyhq.com/posting-api/job-board/example?includeCompensation=true",
    ]);
    expect(result.text).toContain("Train video models.");
    expect(result.text).not.toContain("Run operations.");
  });

  it("never substitutes another job or reads a board named only in unrelated query text", async () => {
    const lookup = vi.fn(async () => ashby);
    for (const url of [
      "https://jobs.ashbyhq.com/example/missing",
      "https://example.ai/careers?ashby_jid=missing",
      "https://other.test/page?link=https://jobs.ashbyhq.com/example/j1",
    ]) expect(await readJobBoard(url, undefined, lookup)).toBeUndefined();
    expect(lookup).toHaveBeenCalledTimes(2);
  });

  it("ignores board links in unrelated query parameters even on an HTML response", async () => {
    const lookup = vi.fn(async () => ashby);
    expect(await readJobBoard("https://other.test/?link=https://jobs.ashbyhq.com/example/j1",
      "<p>Unrelated</p>", lookup)).toBeUndefined();
    expect(lookup).not.toHaveBeenCalled();
  });

  it.each([false, true])("reports failed posting reads with a secondary reader (%s)", async withReader => {
    const url = "https://jobs.ashbyhq.com/example/j1";
    const provider = new KeylessHttpWebProvider({
      resolveHostname: publicResolver,
      pageReader: withReader ? async () => { throw new Error("reader failed"); } : undefined,
      fetch: async input => new Response("", { status: String(input) === url ? 403 : 503 }),
    });
    const result = await webFetchFromTool(provider, ctx, { url });
    expect(result).toMatchObject({ error: expect.stringMatching(/403.*posting.*503/i) });
  });

  it("distinguishes an empty page and a missing job from an unavailable API", async () => {
    const url = "https://jobs.ashbyhq.com/example/missing";
    const provider = new KeylessHttpWebProvider({
      resolveHostname: publicResolver,
      fetch: async input => String(input) === url ? new Response("") : Response.json(ashby),
    });
    expect(await webFetchFromTool(provider, ctx, { url })).toMatchObject({
      error: expect.stringContaining(`Empty response from ${url}. The public posting API returned no matching job.`),
    });
  });

  it("keeps the supplied posting link if the public board returns a non-web link", async () => {
    const url = "https://jobs.ashbyhq.com/example/j1";
    const read = await readJobBoard(url, "", async () => ({
      jobs: [{ id: "j1", title: "Engineer", jobUrl: "javascript:alert(1)" }],
    }));
    expect(read?.url).toBe(url);
    expect(read?.text).not.toContain("javascript:");
  });

  it("does not attach a different job's detail to the selected posting", async () => {
    const read = await readJobBoard("https://job-boards.greenhouse.io/exampleco/jobs/8", "", async url =>
      url.endsWith("/departments") ? { jobs: [{ id: 8, title: "Engineer" }] }
        : { id: 9, title: "Designer", content: "Wrong description" });
    expect(read?.text).not.toContain("Wrong description");
  });

  it("reads the job a careers link selects from the board its embed names", async () => {
    const read = await readJobBoard(
      "https://careers.example.ai/jobs?ashby_jid=j1",
      embedPage,
      readJson,
    );
    expect(read?.title).toBe("AI Research Engineer");
    expect(read?.text).toContain("Train video models.");
  });

  it("lists the board's jobs for a careers page without one selected", async () => {
    const read = await readJobBoard("https://example.ai/careers", embedPage, readJson);
    expect(read?.text).toContain("1. AI Research Engineer | Mountain View");
    expect(read?.text).toContain("2. Chief of Staff");
  });

  it("does not take a board that lacks the selected job, or a page naming no board", async () => {
    expect(
      await readJobBoard("https://example.ai/careers?ashby_jid=other", embedPage, readJson),
    ).toBeUndefined();
    expect(
      await readJobBoard("https://example.ai/careers", "<p>Careers</p>", readJson),
    ).toBeUndefined();
  });

  it("reads a Greenhouse posting's description, though the posting names its departments", async () => {
    const read = await readJobBoard(
      "https://job-boards.greenhouse.io/exampleco/jobs/8",
      "",
      async (url: string) => {
        if (url.endsWith("/exampleco/departments"))
          return {
            departments: [{ name: "Engineering", jobs: [{ id: 8, title: "Backend Engineer" }] }],
          };
        if (url.endsWith("/exampleco/jobs/8"))
          return {
            id: 8,
            title: "Backend Engineer",
            content: "&lt;p&gt;Build the API.&lt;/p&gt;",
            departments: [{ id: 1, name: "Engineering" }],
          };
        throw new Error("404");
      },
    );
    expect(read?.title).toBe("Backend Engineer");
    expect(read?.text).toContain("Build the API.");
  });

  it("lists a drawn page's whole board from the job pages it links to", async () => {
    // Prod 12-15: Datadog's careers page showed 10 of 384 jobs, each linking ?gh_jid= on its own site.
    const drawn =
      "384 jobs available\nSales Engineer\nLinks on this page:\n- Sales Engineer: https://careers.examplecohq.com/detail/7/?gh_jid=7";
    const greenhouse = vi.fn(async (url: string) => {
      // The departments list carries every job with its department, without descriptions.
      if (url === "https://boards-api.greenhouse.io/v1/boards/exampleco/departments")
        return {
          departments: [
            { name: "Sales", jobs: [{ id: 7, title: "Sales Engineer" }] },
            { name: "Engineering", jobs: [{ id: 8, title: "Backend Engineer" }] },
          ],
        };
      throw new Error("404");
    });
    const pages: string[] = [];
    const readPage = async (url: string) => {
      pages.push(url);
      return '<script src="https://boards.greenhouse.io/embed/job_board/js?for=exampleco"></script>';
    };
    const read = await readJobBoard(
      "https://careers.examplecohq.com/all-jobs/",
      drawn,
      greenhouse,
      readPage,
    );
    expect(read?.title).toBe("2 open jobs on this company's Greenhouse job board");
    // A department heads its jobs once, so a 400-job board fits one read (stage 12-15: Datadog's
    // 403 rows with the department on each passed 50,000 characters).
    expect(read?.text).toContain(
      "\n\nEngineering:\n1. Backend Engineer\n\nSales:\n2. Sales Engineer",
    );
    expect(pages).toEqual(["https://careers.examplecohq.com/detail/7/?gh_jid=7"]);
    // A board that does not hold the linked job is not taken.
    expect(
      await readJobBoard(
        "https://careers.examplecohq.com/all-jobs/",
        drawn.replaceAll("7", "9"),
        greenhouse,
        readPage,
      ),
    ).toBeUndefined();
  });
});
