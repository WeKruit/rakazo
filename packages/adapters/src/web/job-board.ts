import { htmlToPlainText, normalizeArticleText } from "@rakazo/core/node/html-text";

/**
 * A careers page often shows its jobs from a hosted job board (Ashby, Greenhouse, Lever) that a
 * script loads after the page, so the page's own HTML has no job in it. Each of these boards
 * publishes the same jobs through a public, keyless job-board API meant for such embeds; this
 * reads that API instead of running the page's scripts. Sources:
 * Ashby https://developers.ashbyhq.com/docs/public-job-posting-api ,
 * Greenhouse https://developers.greenhouse.io/job-board.html ,
 * Lever https://github.com/lever/postings-api .
 */

type Job = {
  id: string;
  title: string;
  location?: string;
  department?: string;
  employment?: string;
  compensation?: string;
  url?: string;
  description?: string;
};

type Board = {
  name: string;
  /** Text in a page or URL that names this board's embed. */
  marker: RegExp;
  /** Board links and embed scripts that carry the board's name. */
  slugs: RegExp[];
  /** A job id the embed puts in the company page's own URL. */
  jobParam?: string;
  /** The board's own pages: [board name, job id]. */
  own(url: URL): [string, string | undefined] | undefined;
  api(slug: string): string;
  jobs(data: unknown): Job[];
  /** One job with its description, for a board whose list leaves descriptions out. */
  posting?(slug: string, id: string): string;
};

const text = (value: unknown) =>
  typeof value === "string" && value.trim() ? value.trim() : undefined;
const record = (value: unknown) =>
  value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
const list = (value: unknown) => (Array.isArray(value) ? value : []);

function postingLink(value: unknown) {
  const link = text(value);
  const url = link && URL.parse(link);
  return url && (url.protocol === "https:" || url.protocol === "http:") && !url.username && !url.password
    ? link : undefined;
}

const BOARDS: Board[] = [
  {
    name: "Ashby",
    marker: /ashbyhq\.com|ashby_embed|ashby_jid/i,
    slugs: [
      /jobs\.ashbyhq\.com\/([\w.-]+)/gi,
      /api\.ashbyhq\.com\/posting-api\/job-board\/([\w.-]+)/gi,
    ],
    jobParam: "ashby_jid",
    own: (url) => {
      if (url.hostname !== "jobs.ashbyhq.com") return undefined;
      const [slug, id] = url.pathname.split("/").filter(Boolean);
      return slug ? [slug, id] : undefined;
    },
    api: (slug) =>
      `https://api.ashbyhq.com/posting-api/job-board/${encodeURIComponent(slug)}?includeCompensation=true`,
    jobs: (data) =>
      list(record(data).jobs).map((raw) => {
        const job = record(raw);
        return {
          id: String(job.id ?? ""),
          title: text(job.title) ?? "",
          location: text(job.location),
          department: text(job.department),
          employment: text(job.employmentType),
          compensation: text(record(job.compensation).compensationTierSummary),
          url: postingLink(job.jobUrl),
          description: text(job.descriptionPlain) ?? htmlText(job.descriptionHtml),
        };
      }),
  },
  {
    name: "Greenhouse",
    marker: /greenhouse\.io|grnhse|gh_jid/i,
    slugs: [
      /greenhouse\.io\/embed\/job_board(?:\/js)?\?for=([\w-]+)/gi,
      /boards-api\.greenhouse\.io\/v1\/boards\/([\w-]+)/gi,
      /(?:job-)?boards\.greenhouse\.io\/(?!embed\b)([\w-]+)/gi,
    ],
    jobParam: "gh_jid",
    own: (url) => {
      if (!/^(job-)?boards\.greenhouse\.io$/.test(url.hostname)) return undefined;
      const parts = url.pathname.split("/").filter(Boolean);
      if (!parts[0] || parts[0] === "embed")
        return url.searchParams.get("for") ? [url.searchParams.get("for")!, undefined] : undefined;
      return [parts[0], parts[1] === "jobs" ? parts[2] : undefined];
    },
    // Every job under its department, without descriptions: a recruiter asks for one team's jobs.
    api: (slug) =>
      `https://boards-api.greenhouse.io/v1/boards/${encodeURIComponent(slug)}/departments`,
    posting: (slug, id) =>
      `https://boards-api.greenhouse.io/v1/boards/${encodeURIComponent(slug)}/jobs/${encodeURIComponent(id)}`,
    jobs: (data) =>
      // A single posting also names its departments; only the board's departments list has no id.
      (record(data).departments && record(data).id === undefined
        ? list(record(data).departments).flatMap((department) =>
            list(record(department).jobs).map((job) => ({
              ...record(job),
              departments: [{ name: record(department).name }],
            })),
          )
        : list(record(data).jobs ?? [data])
      ).map((raw) => {
        const job = record(raw);
        // The board API returns the description as escaped HTML.
        const content = text(job.content);
        return {
          id: String(job.id ?? ""),
          title: text(job.title) ?? "",
          location: text(record(job.location).name),
          department: list(job.departments)
            .map((department) => text(record(department).name))
            .filter(Boolean)
            .join(", "),
          url: postingLink(job.absolute_url),
          description: content ? htmlText(htmlText(content)) : undefined,
        };
      }),
  },
  {
    name: "Lever",
    marker: /lever\.co/i,
    slugs: [/jobs\.lever\.co\/([\w.-]+)/gi, /api\.lever\.co\/v0\/postings\/([\w.-]+)/gi],
    own: (url) => {
      if (url.hostname !== "jobs.lever.co") return undefined;
      const [slug, id] = url.pathname.split("/").filter(Boolean);
      return slug ? [slug, id] : undefined;
    },
    api: (slug) => `https://api.lever.co/v0/postings/${encodeURIComponent(slug)}?mode=json`,
    jobs: (data) =>
      list(data).map((raw) => {
        const job = record(raw);
        const categories = record(job.categories);
        const sections = list(job.lists).map((section) => {
          const item = record(section);
          return [text(item.text), htmlText(item.content)].filter(Boolean).join("\n");
        });
        return {
          id: String(job.id ?? ""),
          title: text(job.text) ?? "",
          location: text(categories.location),
          department: text(categories.team),
          employment: text(categories.commitment),
          url: postingLink(job.hostedUrl),
          description: [text(job.descriptionPlain), ...sections, text(job.additionalPlain)]
            .filter(Boolean)
            .join("\n\n"),
        };
      }),
  },
];

function htmlText(html: unknown): string | undefined {
  return typeof html === "string" && html.trim()
    ? normalizeArticleText(htmlToPlainText(html))
    : undefined;
}

/** The company name a site's own address carries: "creatify" for careers.creatify.ai. */
function siteName(url: URL): string | undefined {
  const labels = url.hostname.replace(/^www\./, "").split(".");
  if (labels.length < 2) return undefined;
  const short = labels.length >= 3 && labels.at(-2)!.length <= 3;
  return labels.at(short ? -3 : -2);
}

export type ReadJson = (url: string) => Promise<unknown>;

/**
 * The jobs of the hosted board a page names: the one job its URL selects, or the open jobs to
 * choose from. Undefined when the page names no board this reads, or the board has no jobs.
 */
export async function readJobBoard(
  pageUrl: string,
  html: string | undefined,
  readJson: ReadJson,
  /** A page's own HTML, to find the board behind a job page the listing links to. */
  readPage?: (url: string) => Promise<string>,
): Promise<{ url: string; title: string; text: string } | undefined> {
  const url = new URL(pageUrl);
  const page = html ?? "";
  for (const board of BOARDS) {
    const own = board.own(url);
    const jobId = own?.[1] ?? (board.jobParam ? url.searchParams.get(board.jobParam) : null);
    if (!own && !jobId && !board.marker.test(page)) continue;
    // An empty page must identify an exact posting by its board URL or embedded job id.
    if (html === undefined && !jobId) continue;
    const named = board.slugs.flatMap((pattern) =>
      [...page.matchAll(pattern)].map((match) => match[1]!),
    );
    // A board named only by its embed is tried under the site's own name; a job id in the URL
    // then has to be on that board.
    const slugs = own ? [own[0]] : [...(html === undefined ? [] : named), siteName(url)];
    const candidates = [...new Set(slugs.filter((slug): slug is string => !!slug))].slice(0, 3);
    for (const slug of candidates) {
      const jobs = await readJson(board.api(slug))
        .then((data) => board.jobs(data).filter((job) => job.id && job.title))
        .catch(() => []);
      if (!jobs.length) continue;
      const selected = jobId
        ? jobs.find((job) => job.id === jobId)
        : jobs.length === 1
          ? jobs[0]
          : undefined;
      if (jobId && !selected && (!own || html === undefined)) continue;
      if (selected?.description === undefined && selected && board.posting) {
        const [full] = await readJson(board.posting(slug, selected.id))
          .then((data) => board.jobs(data))
          .catch(() => []);
        if (full?.id === selected.id && full.description) selected.description = full.description;
      }
      if (selected)
        return {
          url: selected.url ?? pageUrl,
          title: selected.title,
          text: [
            selected.title,
            ...[
              ["Location", selected.location],
              ["Department", selected.department],
              ["Employment type", selected.employment],
              ["Compensation", selected.compensation],
              ["Posting", selected.url],
            ].flatMap(([label, value]) => (value ? [`${label}: ${value}`] : [])),
            selected.description ?? "",
          ]
            .filter(Boolean)
            .join("\n\n"),
        };
      return boardList(pageUrl, board, jobs, jobId);
    }
  }
  // A listing a script draws links each job to a page on the company's own site that carries the
  // board's job id (prod 12-15: Datadog's careers page showed 10 of 384 jobs); that job page's own
  // HTML names the board, which must hold that job.
  if (!readPage || !html) return undefined;
  const site = siteName(url);
  const links = [...html.matchAll(/https?:\/\/[^\s"'<>)\]]+/g)].flatMap((match) => {
    try {
      return [new URL(match[0])];
    } catch {
      return [];
    }
  });
  for (const board of BOARDS) {
    const param = board.jobParam;
    const linked =
      param && links.find((link) => siteName(link) === site && link.searchParams.get(param));
    if (!param || !linked) continue;
    const id = linked.searchParams.get(param);
    const jobPage = await readPage(linked.href).catch(() => "");
    const slugs = [
      ...new Set(
        board.slugs.flatMap((pattern) => [...jobPage.matchAll(pattern)].map((m) => m[1]!)),
      ),
    ].slice(0, 3);
    for (const slug of slugs) {
      const jobs = await readJson(board.api(slug))
        .then((data) => board.jobs(data).filter((job) => job.id && job.title))
        .catch(() => []);
      if (jobs.some((job) => job.id === id)) return boardList(pageUrl, board, jobs, null);
    }
  }
  return undefined;
}

function boardList(pageUrl: string, board: Board, all: Job[], jobId: string | null) {
  // One row per job under its department's heading, named once so a 400-job board fits one read.
  const jobs = [...new Map(all.map((job) => [job.id, job])).values()].sort((a, b) =>
    (a.department ?? "").localeCompare(b.department ?? ""),
  );
  return {
    url: pageUrl,
    title: `${jobs.length} open jobs on this company's ${board.name} job board`,
    text: [
      `This page lists ${jobs.length} open jobs from its ${board.name} job board${jobId ? `; job ${jobId} is not among them` : ""}. Each job's posting link opens its full description.`,
      ...jobs.map((job, index) => {
        const row = [`${index + 1}. ${job.title}`, job.location, job.url]
          .filter(Boolean)
          .join(" | ");
        return job.department && job.department !== jobs[index - 1]?.department
          ? `\n${job.department}:\n${row}`
          : row;
      }),
    ].join("\n"),
  };
}
