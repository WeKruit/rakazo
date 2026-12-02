import { createHash } from "node:crypto";

export const candidateMaterialOrigin = "https://resume.example.test";
const digest = value => createHash("sha256").update(value).digest("hex");

/** Only the exact public originals registered by an isolated play exist on this host. */
export function candidatePublicDocuments() {
  let documents = new Map();
  const reads = [];
  function response(url, method) {
    const body = method === "GET" && documents.get(url);
    return new Response(body || null, {
      status: body ? 200 : 404,
      headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store", "content-security-policy": "default-src 'none'" },
    });
  }
  return {
    register(originals) {
      const registered = new Map(documents);
      for (const { url, text } of originals) {
        const target = new URL(url);
        if (target.origin !== candidateMaterialOrigin || target.username || target.password ||
            target.hash || target.href !== url || typeof text !== "string" || !text.trim())
          throw Error("A candidate original requires its exact isolated HTTPS URL and text.");
        if (registered.has(url) && registered.get(url) !== text)
          throw Error("A different original already occupies this URL.");
        registered.set(url, text);
      }
      documents = registered;
    },
    response,
    reads: url => reads.filter(read => read.url === url),
    async handle(request, prisma) {
      if (request.method === "POST") {
        try {
          this.register(await request.json());
          return new Response(null, { status: 204 });
        } catch (error) {
          return new Response(String(error), { status: 400 });
        }
      }
      const query = new URL(request.url).searchParams;
      const url = query.get("url");
      if (request.method !== "GET" || !url) return new Response(null, { status: 400 });
      if (!query.has("reads")) return response(url, request.method);
      const served = this.reads(url);
      const events = await prisma.event.findMany({
        where: {
          type: "recruiting.material.read", runId: { in: served.map(read => read.runId) },
          payload: { path: ["url"], equals: url },
        },
        select: { id: true, runId: true, botId: true, payload: true, threadId: true, thread: { select: { activeRecruitingRoleId: true } } },
      });
      return Response.json(served.map(read => {
        const event = events.find(event => event.runId === read.runId && event.botId === read.botId);
        return { ...read, materialRead: event ? {
          eventId: event.id, roleId: event.thread.activeRecruitingRoleId, threadId: event.threadId, payload: event.payload,
        } : null };
      }), { headers: { "cache-control": "no-store" } });
    },
    web(createWebProvider, standard = createWebProvider()) {
      const reader = createWebProvider("keyless-http", {
        resolveHostname: async host => {
          if (host !== new URL(candidateMaterialOrigin).hostname) throw Error("Unknown isolated document host");
          return [{ address: "203.0.113.10", family: 4 }];
        },
        fetch: async (url, init) => response(String(url), init.method),
        pageReader: undefined,
      });
      return {
        describe: () => standard.describe(),
        search: (request, context) => standard.search(request, context),
        async fetch(request, context) {
          const target = URL.parse(request.url);
          if (target?.origin !== candidateMaterialOrigin) return standard.fetch(request, context);
          const read = await reader.fetch(request, context);
          if (context.runId && context.botId) {
            reads.push({ at: new Date().toISOString(), runId: context.runId, botId: context.botId,
              url: read.url, sha256: digest(documents.get(read.url)), textSha256: digest(read.text), truncated: read.truncated });
          }
          return read;
        },
      };
    },
  };
}
