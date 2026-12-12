// Record and replay the people-search provider for one simulated play, VCR-style: the model and
// the product stay live, and only the paid search responses come from a recording of the same
// play. Follows the record/replay practice of VCR (github.com/vcr/vcr) and Polly.js
// (netflix.github.io/pollyjs): requests are matched by kind and order, not by their exact bytes,
// because the agent words each search itself. Run ids and the time each run took are kept, so
// the product's polling, wake and continuation paths see the same run lifecycle as recorded.
// A request with no recording goes to the live provider and is logged as a miss.
import { appendFileSync, existsSync, readFileSync } from "node:fs";

const DISCOVERY = new Set(["initialize", "notifications/initialized", "tools/list", "ping"]);
const RUN = /^\/agent\/runs\/([^/]+)$/;
const RUN_EVENTS = /^\/agent\/runs\/([^/]+)\/events$/;
const RUN_CANCEL = /^\/agent\/runs\/([^/]+)\/cancel$/;
const TIMES = ["createdAt", "startedAt", "completedAt", "updatedAt", "failedAt", "cancelledAt"];

async function bodyText(input, init) {
  const body = init?.body;
  if (typeof body === "string") return body;
  if (body instanceof ArrayBuffer || ArrayBuffer.isView(body)) return new Response(body).text();
  if (body === undefined && input instanceof Request) return input.clone().text();
  return "";
}

function json(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/** What a provider request is, for matching: null means it costs nothing and stays live. */
export async function classifyExaRequest(input, init) {
  const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
  const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
  const path = url.pathname.replace(/\/$/, "");
  if (url.hostname === "mcp.exa.ai" && method === "POST") {
    const rpc = json(await bodyText(input, init));
    const batch = Array.isArray(rpc) ? rpc : [rpc];
    if (batch.every((item) => DISCOVERY.has(item?.method))) return null;
    if (batch.length !== 1 || batch[0]?.method !== "tools/call") return null;
    return { kind: `mcp:${batch[0].params?.name}`, rpcId: batch[0].id };
  }
  if (url.hostname !== "api.exa.ai") return null;
  if (method === "POST" && path === "/agent/runs") {
    const body = json(await bodyText(input, init));
    // A re-check of people already found names them in input.data; discovery does not.
    return { kind: body?.input?.data ? "run:recheck" : "run:discover", create: true, metadata: body?.metadata };
  }
  if (method === "GET" && path === "/agent/runs") return { list: true };
  let match = RUN_EVENTS.exec(path);
  if (method === "GET" && match) return { events: decodeURIComponent(match[1]) };
  match = RUN_CANCEL.exec(path);
  if (method === "POST" && match) return { cancel: decodeURIComponent(match[1]) };
  match = RUN.exec(path);
  if (method === "GET" && match) return { poll: decodeURIComponent(match[1]) };
  if (method === "POST" && (path === "/search" || path === "/contents")) {
    const body = json(await bodyText(input, init));
    const pages = body?.ids ?? body?.urls;
    const key = Array.isArray(pages) ? `:${[...pages].sort().join(" ")}` : "";
    return { kind: `${path.slice(1)}${path === "/contents" ? key : ""}`, pages: path === "/contents" ? pages : undefined };
  }
  return null;
}

function headerValue(init, input, name) {
  const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
  return headers.get(name);
}

function sse(events) {
  return events
    .map((e) => `${e.id ? `id: ${e.id}\n` : ""}${e.event ? `event: ${e.event}\n` : ""}data: ${e.data}\n\n`)
    .join("");
}

/**
 * Wrap `upstream` (the fetch the product would otherwise use). mode "record" writes every paid
 * provider answer to `file` as JSON lines; mode "replay" answers from `file`.
 */
export function exaCassette({ mode, file, upstream, now = Date.now, log = console.log }) {
  if (mode !== "record" && mode !== "replay") throw new Error(`Unknown search cassette mode ${mode}`);
  const seq = new Map();
  const next = (kind) => {
    const n = seq.get(kind) ?? 0;
    seq.set(kind, n + 1);
    return n;
  };
  const counts = { recorded: 0, replayed: 0, missed: 0 };
  const created = new Map(); // run id -> local time its create answered
  const write = (entry) => {
    appendFileSync(file, `${JSON.stringify(entry)}\n`);
    counts.recorded++;
  };

  let tape;
  const load = () => {
    if (tape) return tape;
    if (!existsSync(file)) throw new Error("The search cassette to replay is missing");
    tape = { calls: new Map(), polls: new Map(), events: new Map(), cancels: new Map(), pages: new Map() };
    for (const line of readFileSync(file, "utf8").split("\n")) {
      const entry = json(line);
      if (!entry) continue;
      if (entry.type === "call") tape.calls.set(`${entry.kind}#${entry.seq}`, entry);
      // Page contents are the same whichever batch read them, so they are kept page by page too.
      if (entry.type === "call" && entry.kind.startsWith("contents") && entry.status === 200) {
        const body = json(entry.body);
        for (const result of body?.results ?? [])
          tape.pages.set(result.url ?? result.id, {
            result,
            status: (body.statuses ?? []).find((s) => s.id === result.url || s.id === result.id),
          });
      }
      if (entry.type === "poll") (tape.polls.get(entry.runId) ?? tape.polls.set(entry.runId, []).get(entry.runId)).push(entry);
      if (entry.type === "event") {
        const list = tape.events.get(entry.runId) ?? tape.events.set(entry.runId, []).get(entry.runId);
        if (!list.some((e) => e.id === entry.id)) list.push(entry);
      }
      if (entry.type === "cancel") tape.cancels.set(entry.runId, entry);
    }
    for (const list of tape.polls.values()) list.sort((a, b) => a.t - b.t);
    for (const list of tape.events.values()) list.sort((a, b) => a.t - b.t);
    return tape;
  };

  if (mode === "record")
    return async (input, init) => {
      const what = await classifyExaRequest(input, init);
      if (!what || what.list) return upstream(input, init);
      const response = await upstream(input, init);
      const contentType = response.headers.get("content-type") ?? "";
      if (what.events) {
        // Pass the stream through as it arrives and note each event's time since its run started.
        const runId = what.events;
        const started = created.get(runId) ?? now();
        let buffer = "";
        const decoder = new TextDecoder();
        const recorder = new TransformStream({
          transform(chunk, controller) {
            controller.enqueue(chunk);
            buffer += decoder.decode(chunk, { stream: true });
            let end = buffer.indexOf("\n\n");
            while (end >= 0) {
              const block = buffer.slice(0, end);
              buffer = buffer.slice(end + 2);
              const event = { type: "event", runId, t: now() - started };
              const data = [];
              for (const line of block.split("\n")) {
                const colon = line.indexOf(":");
                const field = colon < 0 ? line : line.slice(0, colon);
                const value = colon < 0 ? "" : line.slice(colon + 1).replace(/^ /, "");
                if (field === "id") event.id = value;
                if (field === "event") event.event = value;
                if (field === "data") data.push(value);
              }
              if (event.id || data.length) write({ ...event, data: data.join("\n") });
              end = buffer.indexOf("\n\n");
            }
          },
        });
        if (!response.body || !response.ok) return response;
        return new Response(response.body.pipeThrough(recorder), {
          status: response.status,
          headers: response.headers,
        });
      }
      const body = await response.clone().text();
      const base = { status: response.status, contentType, body };
      if (what.poll) {
        const started = created.get(what.poll);
        write({ type: "poll", runId: what.poll, t: started === undefined ? 0 : now() - started, ...base });
      } else if (what.cancel) write({ type: "cancel", runId: what.cancel, ...base });
      else {
        write({ type: "call", kind: what.kind, seq: next(what.kind), ...base });
        const id = what.create ? json(body)?.id : undefined;
        if (id) created.set(id, now());
      }
      return response;
    };

  const runs = new Map(); // recorded run id -> { at, metadata, shift, cancelled }
  // Shift the run's own timestamps to this replay's clock and give it this play's dispatch token.
  const restamp = (text, run) => {
    const body = json(text);
    if (!body || typeof body !== "object") return text;
    for (const field of TIMES)
      if (typeof body[field] === "string" && Number.isFinite(Date.parse(body[field])))
        body[field] = new Date(Date.parse(body[field]) + run.shift).toISOString();
    if (run.metadata && body.request && typeof body.request === "object") body.request.metadata = run.metadata;
    if (run.cancelled && body.status !== "completed" && body.status !== "failed") body.status = "cancelled";
    return JSON.stringify(body);
  };
  const answer = (entry, body = entry.body) =>
    new Response(body, {
      status: entry.status,
      headers: entry.contentType ? { "content-type": entry.contentType } : {},
    });
  const miss = (what, input, init) => {
    counts.missed++;
    log("exa-cassette", JSON.stringify({ miss: what.kind ?? what.poll ?? what.events ?? what.cancel, ...counts }));
    return upstream(input, init);
  };
  const latestPoll = (runId) => {
    const run = runs.get(runId);
    const polls = load().polls.get(runId) ?? [];
    if (!run || !polls.length) return null;
    const elapsed = now() - run.at;
    let pick = polls[0];
    for (const poll of polls) if (poll.t <= elapsed) pick = poll;
    return pick;
  };

  return async (input, init) => {
    const what = await classifyExaRequest(input, init);
    if (!what) return upstream(input, init);
    const recorded = load();
    if (what.list) {
      const data = [...runs.keys()].flatMap((id) => {
        const poll = latestPoll(id);
        const body = poll && json(restamp(poll.body, runs.get(id)));
        return body ? [body] : [];
      });
      return Response.json({ data, hasMore: false });
    }
    if (what.poll || what.cancel || what.events) {
      const runId = what.poll ?? what.cancel ?? what.events;
      const run = runs.get(runId);
      if (!run) return miss(what, input, init);
      counts.replayed++;
      if (what.cancel) {
        run.cancelled = true;
        const entry = recorded.cancels.get(runId) ?? latestPoll(runId);
        return entry ? answer(entry, restamp(entry.body, run)) : miss(what, input, init);
      }
      if (what.events) {
        const after = headerValue(init, input, "last-event-id");
        const list = (recorded.events.get(runId) ?? []).filter((e) => e.t <= now() - run.at);
        const from = after ? list.findIndex((e) => e.id === after) + 1 : 0;
        return new Response(sse(list.slice(from)), { status: 200, headers: { "content-type": "text/event-stream" } });
      }
      const poll = latestPoll(runId);
      return poll ? answer(poll, restamp(poll.body, run)) : miss(what, input, init);
    }
    const entry = recorded.calls.get(`${what.kind}#${next(what.kind)}`);
    if (!entry && Array.isArray(what.pages) && what.pages.every((page) => recorded.pages.has(page))) {
      counts.replayed++;
      const pages = what.pages.map((page) => recorded.pages.get(page));
      return Response.json({
        results: pages.map((page) => page.result),
        statuses: pages.flatMap((page) => (page.status ? [page.status] : [])),
        costDollars: { total: 0 },
      });
    }
    if (!entry) return miss(what, input, init);
    counts.replayed++;
    if (what.rpcId !== undefined) {
      // A JSON-RPC answer must carry the id of this request, whether sent as JSON or as an event.
      const swap = (message) => (message && typeof message === "object" ? { ...message, id: what.rpcId } : message);
      if (entry.contentType.startsWith("text/event-stream"))
        return answer(entry, entry.body.replace(/^data: (.*)$/gm, (_, data) => `data: ${JSON.stringify(swap(json(data)) ?? data)}`));
      return answer(entry, JSON.stringify(swap(json(entry.body))));
    }
    if (what.create) {
      const body = json(entry.body);
      if (body?.id) {
        const recordedAt = Date.parse(body.createdAt);
        runs.set(body.id, {
          at: now(),
          metadata: what.metadata,
          shift: Number.isFinite(recordedAt) ? now() - recordedAt : 0,
          cancelled: false,
        });
        return answer(entry, restamp(entry.body, runs.get(body.id)));
      }
    }
    return answer(entry);
  };
}
