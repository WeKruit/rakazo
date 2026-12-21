// The calls a recruiter's browser makes, for the simulated customer (simulated-customer.mjs and
// its browser, simulated-ui.mjs): sign in, send, answer cards, wait for
// replies, read what the recruiter saw, and stop open work at the end.
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { serverFailure } from "./journey-gate.mjs";
import { AGENT_BRIEF, botText, replyTimes, roleLinkOf } from "./real-user-checks.mjs";

const BASE = (process.env.RAKAZO_URL ?? "").replace(/\/$/, "");
const ORIGIN = (process.env.RAKAZO_ORIGIN ?? BASE).replace(/\/$/, "");
export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// The test environment, not the product, failed: a server error, an overload or a dropped
// connection. Reported apart from product failures, so it never reads as a bad reply.
export class InfraError extends Error {}
export const INFRA = [429, 500, 502, 503, 504];
/** Which layer refused a request: Cloudflare answers with cf-ray and "error code: 10xx", Modal's edge
 * with its own headers and a non-JSON body, the app with JSON. */
export const edgeDetail = (headers, text, attempts, startedAt) =>
  ["server", "cf-ray", "x-envoy-upstream-service-time", "retry-after"]
    .map(
      (name) => `${name === "x-envoy-upstream-service-time" ? "envoy" : name}=${headers.get(name)}`,
    )
    .concat(
      `attempts=${attempts}`,
      `elapsed=${Math.round((Date.now() - startedAt) / 1000)}s`,
      `body=${text.slice(0, 200)}`,
    )
    .join(" ");
// Requests this process made, so a run can say what it cost the server.
let requests = 0;
export const requestCount = () => requests;

// Sign-ins share one limit (100 per 15 minutes) with every test on the environment, so a session
// is kept per account and reused by every play, sample and run on this machine, and by the
// browser, until the server stops accepting it. It is a credential: kept outside the repository,
// readable only by this user.
const SESSIONS = path.join(os.tmpdir(), "rakazo-test-sessions");
const sessionFile = (email) =>
  path.join(
    SESSIONS,
    `${createHash("sha256").update(`${BASE}\n${email.toLowerCase()}`).digest("hex")}.cookie`,
  );
async function savedSession(email) {
  let saved;
  try {
    saved = fs.readFileSync(sessionFile(email), "utf8").trim();
  } catch {
    return "";
  }
  const response = await fetch(`${BASE}/api/auth/get-session`, {
    headers: { origin: ORIGIN, cookie: saved },
  }).catch(() => null);
  const session = response?.ok ? await response.json().catch(() => null) : null;
  return session?.user?.email?.toLowerCase() === email.toLowerCase() ? saved : "";
}

export function client() {
  let cookie = "";
  const auth = async (email, password) => {
    cookie = await savedSession(email);
    if (cookie) return;
    // Sign-ins share one limit with every other test on the environment: wait as long as the
    // server asks, for up to about 15 minutes.
    for (let attempt = 0; attempt < 8; attempt += 1) {
      const response = await fetch(`${BASE}/api/auth/sign-in/email`, {
        method: "POST",
        headers: { "content-type": "application/json", origin: ORIGIN },
        body: JSON.stringify({ email, password }),
      }).catch(() => null);
      if (!response || INFRA.includes(response.status)) {
        const after = Number(response?.headers.get("retry-after"));
        await sleep(Math.min(after > 0 ? after * 1000 : 60_000, 180_000));
        continue;
      }
      if (!response.ok) throw new Error(`sign-in ${response.status}`);
      cookie = (response.headers.getSetCookie?.() ?? [])
        .map((line) => line.split(";")[0])
        .join("; ");
      fs.mkdirSync(SESSIONS, { recursive: true, mode: 0o700 });
      fs.writeFileSync(sessionFile(email), cookie, { mode: 0o600 });
      return;
    }
    throw new InfraError("sign-in still refused after about 15 minutes");
  };
  const rpc = async (route, json) => {
    const read = /\/(get|head|messages|list|page|backgroundTasks)$/.test(route);
    let response;
    let attempts = 0;
    const startedAt = Date.now();
    // Reads ride out a restart of the test environment (about two minutes); a write is sent once.
    for (let attempt = 0; ; attempt += 1) {
      requests += 1;
      attempts = attempt + 1;
      response = await fetch(`${BASE}/rpc/${route}`, {
        method: "POST",
        headers: { "content-type": "application/json", origin: ORIGIN, cookie },
        body: JSON.stringify({ json }),
      }).catch(() => null);
      // A read can also lose a short-lived conflict (409) while the account is busy; try it again.
      const retry = response && (INFRA.includes(response.status) || response.status === 409);
      if (!read || attempt >= 8 || (response && !retry)) break;
      // A rate limit lasts longer than a restart: honour Retry-After, else wait a minute.
      const after = Number(response?.headers.get("retry-after"));
      await sleep(
        response?.status === 429 ? (after > 0 ? Math.min(after, 300) * 1000 : 60_000) : 15_000,
      );
    }
    if (!response) throw new InfraError(`${route}: no response`);
    const text = await response.text().catch(() => "");
    let body = {};
    try {
      body = JSON.parse(text);
    } catch {}
    // The app answering with a server error is the product failing; only the edge's is the environment.
    if (serverFailure(response.status, response.headers.get("content-type")) === "environment")
      throw new InfraError(
        `${route} ${response.status} ${edgeDetail(response.headers, text, attempts, startedAt)}`,
      );
    if (!response.ok) {
      const detail =
        body?.json?.message ?? body?.message ?? body?.error?.message ?? JSON.stringify(body);
      throw Object.assign(
        new Error(`${route} ${response.status}${detail ? `: ${String(detail).slice(0, 160)}` : ""}`),
        { status: response.status },
      );
    }
    return body.json;
  };
  /** The events of a live stream (the same server-sent events the web app reads). */
  rpc.stream = async function* (route, json, signal) {
    requests += 1;
    const response = await fetch(`${BASE}/rpc/${route}`, {
      method: "POST",
      signal,
      headers: {
        "content-type": "application/json",
        accept: "text/event-stream",
        origin: ORIGIN,
        cookie,
      },
      body: JSON.stringify({ json }),
    });
    if (!response.ok || !response.body) throw new Error(`${route} ${response.status}`);
    const decoder = new TextDecoder();
    let buffer = "";
    for await (const chunk of response.body) {
      buffer += decoder.decode(chunk, { stream: true });
      for (let end = buffer.indexOf("\n\n"); end >= 0; end = buffer.indexOf("\n\n")) {
        const frame = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        const data = frame
          .split("\n")
          .filter((line) => line.startsWith("data:"))
          .map((line) => line.slice(5).trimStart())
          .join("\n");
        if (/^event: done$/m.test(frame)) return;
        if (data) yield JSON.parse(data)?.json;
      }
    }
  };
  /** The signed-in account's own display name, as the product shows it and Kruit signs with it. */
  const name = async () => {
    const response = await fetch(`${BASE}/api/auth/get-session`, {
      headers: { origin: ORIGIN, cookie },
    });
    return response.ok ? ((await response.json().catch(() => null))?.user?.name ?? null) : null;
  };
  /**
   * A throwaway test account is done after its play: delete it through the product's own account
   * deletion, which removes its roles, bots, files, routines and memory with it.
   */
  const deleteAccount = async (email, password) => {
    const response = await fetch(`${BASE}/api/auth/delete-user`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: ORIGIN, cookie },
      body: JSON.stringify({ password }),
    });
    if (!response.ok) throw new Error(`delete-user ${response.status}`);
    fs.rmSync(sessionFile(email), { force: true });
  };
  return { auth, rpc, name, deleteAccount, cookie: () => cookie };
}

// Waiting without polling: each watched chat keeps one live event stream open, like the web app,
// and a chat's messages are read again only after one of its events arrives. Re-reading every
// chat every few seconds made two thirds of a test day's 200k requests (11-13).
const live = new WeakMap();
function liveOf(rpc) {
  let state = live.get(rpc);
  if (!state) {
    state = {
      streams: new Map(),
      connected: new Set(),
      versions: new Map(),
      cache: new Map(),
      // Per run: when it started and when its first live progress line (a tool step) showed.
      runs: new Map(),
      changed: 0,
      waiters: new Set(),
      abort: new AbortController(),
    };
    live.set(rpc, state);
  }
  return state;
}
function changedIn(state, groupId, activity = true) {
  state.versions.set(groupId, (state.versions.get(groupId) ?? 0) + 1);
  // A reconnect with nothing new only drops the cached read; it is not activity.
  if (!activity) return;
  state.changed = Date.now();
  for (const wake of state.waiters) wake();
  state.waiters.clear();
}
// The live progress line the chat draws while a run works (a tool step, such as "Finding
// emails") is a reply the recruiter sees (maintainer 12-16: it counts as the first reply). The
// stream's run events give each run's start and first step; messages never carry them.
function noteRun(state, groupId, event) {
  if (!event.runId) return;
  const run = state.runs.get(event.runId) ?? {};
  if (event.type === "run.started") {
    run.startedAt ??= Date.parse(event.createdAt);
    if (event.payload?.trigger === "user") {
      run.groupId = groupId;
      run.sourceMessageId = event.payload.sourceMessageId;
    }
  }
  if (event.type === "agent.tool.called") {
    const at = Date.parse(event.payload?.startedAt ?? event.createdAt);
    if (Number.isFinite(at)) run.firstStepAt = Math.min(run.firstStepAt ?? at, at);
  }
  // A run that ended in an error is a failed turn even when its only trace was a tool step
  // (liveCL step 5). Kept per run, so a later retry of the same ask does not erase it.
  if (event.type === "run.failed") {
    run.failedAt ??= Date.parse(event.createdAt);
    run.error ??= typeof event.payload?.error === "string" ? event.payload.error : undefined;
  }
  state.runs.set(event.runId, run);
}
// A chat opened late (a role the play has just found) replays its recent events, so a run that
// started before the stream opened still has its start and first step.
const REPLAY_EVENTS = 500;
async function follow(rpc, state, groupId) {
  let seen = null;
  while (!state.abort.signal.aborted) {
    try {
      const { cursor } = await rpc("threads/head", { groupId });
      state.connected.add(groupId);
      // Whatever happened before the stream opened is read fresh; it is activity only when the
      // chat moved on while the stream was closed.
      changedIn(state, groupId, seen !== null && cursor > seen);
      const from = seen ?? Math.max(0, cursor - REPLAY_EVENTS);
      seen = cursor;
      // Heartbeats keep the connection open; they are not a change. Replayed events are not either.
      for await (const event of rpc.stream(
        "threads/subscribe",
        { groupId, cursor: from },
        state.abort.signal,
      ))
        if (event?.type && event.type !== "heartbeat") {
          noteRun(state, groupId, event);
          if (!((event.seq ?? Infinity) > cursor)) continue;
          seen = Math.max(seen, event.seq ?? seen);
          changedIn(state, groupId);
        }
    } catch {}
    state.connected.delete(groupId);
    if (!state.abort.signal.aborted) await sleep(5_000);
  }
}
/**
 * The account's one live stream (spaces/subscribe, the sidebar's own): a role frame or a
 * recruiting data change wakes changeOrTimeout, the way the page learns of changes, so a watcher
 * needs no short timer (round AP: a 3 s timer read groups, messages and role state for six plays
 * at once while first-person speed was measured). A role the play has not listed yet marks the
 * roster changed, so the next activeGroupsOf lists the chats afresh.
 */
export function followAccount(rpc) {
  const state = liveOf(rpc);
  state.account ??= (async () => {
    while (!state.abort.signal.aborted) {
      try {
        for await (const frame of rpc.stream("spaces/subscribe", {}, state.abort.signal)) {
          if (!frame?.groupId && !frame?.recruiting) continue;
          if (frame.groupId && !watched.get(rpc)?.groups?.some((group) => group.id === frame.groupId))
            state.rosterChanged = true;
          state.changed = Date.now();
          for (const wake of state.waiters) wake();
          state.waiters.clear();
        }
      } catch {}
      if (!state.abort.signal.aborted) await sleep(5_000);
    }
  })();
}
/** Keeps a live stream open for each of these chats. */
export function follows(rpc, groups) {
  const state = liveOf(rpc);
  for (const group of groups)
    if (!state.streams.has(group.id)) state.streams.set(group.id, follow(rpc, state, group.id));
}
/** Resolves when any watched chat changes, or after `ms`. */
export function changeOrTimeout(rpc, ms) {
  const state = liveOf(rpc);
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      state.waiters.delete(wake);
      resolve(false);
    }, ms);
    // Changes come in bursts while Kruit writes; one wake per burst is enough.
    const wake = () => {
      clearTimeout(timer);
      setTimeout(() => resolve(true), 2_000);
    };
    state.waiters.add(wake);
  });
}
/** When any watched chat last changed. */
export const lastChange = (rpc) => liveOf(rpc).changed;
/** Closes every stream of this account (at the end of a play). */
export function unfollowAll(rpc) {
  liveOf(rpc).abort.abort();
  live.delete(rpc);
}

export const openCards = (message) =>
  (message.blocks ?? []).filter(
    (block) => block.kind === "ask" && (!block.status || block.status === "pending"),
  );

export async function groupsOf(rpc) {
  const groups = [];
  for (let offset = 0; offset !== null && offset !== undefined; ) {
    const page = await rpc("groups/page", { offset, archived: false });
    groups.push(...page.items);
    offset = page.nextOffset;
  }
  return groups;
}
/** A chat archived after the chat list was read (a play that archives a role) has no messages
 * route any more: its 404 means gone, not a product error (stage 73bc35a8, 12-15). */
async function chatMessages(rpc, input) {
  try {
    return (await rpc("threads/messages", input))?.messages;
  } catch (error) {
    if (error?.status === 404) return undefined;
    throw error;
  }
}
export async function messagesOf(rpc, groupId) {
  const state = live.get(rpc);
  const version = state?.versions.get(groupId);
  const cached = state?.cache.get(groupId);
  // A followed chat with no event since the last read has not changed.
  if (state?.connected.has(groupId) && cached && cached.version === version) return cached.messages;
  const messages = (await chatMessages(rpc, { groupId, includePeerRuns: true })) ?? [];
  if (state?.connected.has(groupId)) state.cache.set(groupId, { version, messages });
  return messages;
}

/** Only a persisted input or a particular answered card can identify the product's response. */
export async function actionReplyTimes(rpc, since, action) {
  const sources = new Set();
  const replies = [];
  const groups = new Set(action.map((ref) => ref.groupId));
  async function during(groupId) {
    const messages = [];
    let before;
    do {
      const page = await rpc("threads/messages", { groupId, includeReplySources: true, before }).catch((error) => {
        // A chat archived during the play (the move archived its role) has no messages route.
        if (error?.status === 404) return { messages: [] };
        throw error;
      });
      messages.push(...page.messages);
      if (!page.messages.length || page.messages.some((m) => Date.parse(m.createdAt) < since)) break;
      before = page.olderCursor;
    } while (Number.isInteger(before));
    return messages;
  }
  for (const groupId of groups) {
    const messages = await during(groupId);
    replies.push(...messages);
    for (const ref of action.filter((item) => item.groupId === groupId)) {
      if (ref.cardId) {
        sources.add(ref.cardId);
        // A card whose paused call had ended takes the answer as the recruiter's message replying
        // to the card (threads/answer, closed ask), and the reply then names that message (t16
        // open-role-save-requirements #1, 12-16: the count card's answer was never linked).
        for (const m of messages)
          if (m.role === "user" && m.replyToMessageId === ref.cardId && Date.parse(m.createdAt) >= since)
            sources.add(m.id);
      }
      if (Number.isInteger(ref.seq)) {
        const userMessage = messages.find((m) => m.seq === ref.seq && m.role === "user" && !handoff(m) && !m.internal);
        if (userMessage) ref.messageId = userMessage.id;
      }
      if (ref.messageId) sources.add(ref.messageId);
    }
  }
  // A linked role may appear before the sidebar's cached group list refreshes. A handoff to an
  // existing role may have no new card. Both still require the original recruiter's message ID.
  if ([...groups].some((id) => id.startsWith("recruiting-global-")) && sources.size) {
    const targets = new Set((await activeGroupsOf(rpc)).map((group) => group.id));
    for (const m of replies) {
      if (!m.internal && m.requestMessageIds?.some((id) => sources.has(id))) {
        const target = roleLinkOf(m)?.groupId;
        if (target) targets.add(target);
      }
    }
    for (const groupId of targets) {
      if (groups.has(groupId)) continue;
      replies.push(...await during(groupId));
    }
  }
  const linked = replies.filter((m) => m.requestMessageIds?.some((id) => sources.has(id)));
  // A run that started for this action shows its progress line at its first step. A run already
  // working before the action (a steer mid-run) is showing earlier work, so only its words count.
  const runs = live.get(rpc)?.runs;
  const runIds = new Set(linked.map((m) => m.runId).filter(Boolean));
  // A run can fail before writing any message. Only its own chat and exact input identify it.
  for (const [id, run] of runs ?? []) {
    if (!run.sourceMessageId || !run.failedAt || !(run.startedAt >= since)) continue;
    if (action.some((ref) => ref.groupId === run.groupId && ref.messageId === run.sourceMessageId))
      runIds.add(id);
  }
  const started = [...runIds].map((runId) => runs?.get(runId)).filter((run) => run?.startedAt >= since);
  // A failed run's progress line did not answer the action: it stays reviewable as
  // firstStepSeconds but does not make the first usable reply earlier (liveCL step 5).
  const steps = started.filter((run) => !run.failedAt).map((run) => run.firstStepAt);
  const runFailures = [...runIds]
    .map((runId) => ({ runId, run: runs?.get(runId) }))
    .filter(({ run }) => run?.failedAt >= since)
    .sort((a, b) => a.run.failedAt - b.run.failedAt)
    .map(({ runId, run }) => ({ runId, seconds: (run.failedAt - since) / 1000, error: run.error ?? null }));
  const times = replyTimes(linked, since, steps);
  if (!runFailures.length) return times;
  const { firstStepSeconds } = replyTimes([], since, started.map((run) => run.firstStepAt));
  return { ...times, ...(firstStepSeconds === undefined ? {} : { firstStepSeconds }), runFailures };
}
// The chat list's flag, as the sidebar shows it: the server's one read of what is running for the
// conversation (teammates' turns and provider jobs included). Branch play 11-29,
// long-search-finishes: a view that left a teammate's run out read a role's search as idle, and
// Stop ended it.
export const working = async (rpc, groupId) =>
  (await groupsOf(rpc)).some((group) => group.id === groupId && group.working === true);

/** Every watched chat, until all are idle and quiet, or a card is open when wanted. */
export async function settle(
  rpc,
  { quietMs = 30_000, limitMs = 6 * 60_000, untilCard = false } = {},
) {
  const startedAt = Date.now();
  while (Date.now() - startedAt < limitMs) {
    const groups = await activeGroupsOf(rpc);
    if (untilCard) {
      const all = (
        await Promise.all(
          groups.map(async (group) =>
            (await messagesOf(rpc, group.id)).map((message) => ({ ...message, groupId: group.id })),
          ),
        )
      ).flat();
      const card = all.findLast(
        (message) =>
          message.role !== "user" &&
          message.runId &&
          openCards(message).some((block) => !block.approvalEffectId && !block.requestedSchema),
      );
      if (card) return card;
      await changeOrTimeout(rpc, 30_000);
      continue;
    }
    const quietFor = Date.now() - Math.max(lastChange(rpc), startedAt);
    if (quietFor < quietMs) {
      await changeOrTimeout(rpc, quietMs - quietFor);
      continue;
    }
    // A role opened during this step is not in the cached sidebar yet: list the chats again.
    const current = await activeGroupsOf(rpc, { refresh: true });
    const busy = await Promise.all(current.map((group) => working(rpc, group.id)));
    if (!busy.some(Boolean)) return null;
    // Working but silent (a long tool call): look again on the next event or in a minute.
    await changeOrTimeout(rpc, 60_000);
  }
  return null;
}

/** What the recruiter saw in each chat, oldest first; the server records typed card answers. */
/** Only this play's messages: a reused fixture account keeps earlier runs' history. */
// A user-role row an agent wrote is a handoff, not the recruiter: it carries a bot id, or it is
// the brief one agent writes for another ("Goal: … Done when: …").
export const handoff = (message) =>
  message.role === "user" &&
  (Boolean(message.botId) ||
    (message.blocks ?? []).some((block) => block.kind === "bot_message_received") ||
    AGENT_BRIEF.test(botText(message)));
// Card titles the product writes in English are translated by the web app into the reader's UI
// language ("Confirm sending email" → "确认发送邮件"). A recruiter who writes Chinese is read as
// one with a Chinese UI, so the language check sees the title they see.
const ZH_UI = (() => {
  const file = new URL("../../apps/web/src/locales/zh-CN/messages.po", import.meta.url);
  const titles = new Map();
  const text = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
  for (const [, id, str] of text.matchAll(/^msgid "(.+)"\nmsgstr "(.+)"$/gm)) titles.set(id, str);
  return titles;
})();
const asSeen = (text, chinese) =>
  chinese
    ? text.replace(/^([^\n→]+?)(?= → |$)/gm, (title) => ZH_UI.get(title.trim()) ?? title)
    : text;
/** The expandable customer card in the web app reads the structured draft, including edits. */
export function recruiterCardDetail(block) {
  if (block.kind !== "ask" || block.input === "secret") return "";
  const reply = block.mailReply;
  if (!reply) return block.detail ?? "";
  const anchor = [reply.inReplyTo?.subject, reply.inReplyTo?.sender].filter(Boolean).join(" · ");
  return [
    anchor && `In reply to: ${anchor}`,
    // The card quotes the email being answered, so the reader sees what arrived, not only the draft.
    reply.inReplyTo?.receivedContent?.text && `Their email: ${reply.inReplyTo.receivedContent.text}`,
    reply.from && `From: ${reply.from}`,
    `To: ${(reply.to ?? []).join(", ")}`,
    reply.cc?.length && `Cc: ${reply.cc.join(", ")}`,
    reply.bcc?.length && `Bcc: ${reply.bcc.join(", ")}`,
    `Subject: ${reply.subject}`,
    ...(reply.status === "needs_approval" && reply.canAnswer !== false && block.status !== "expired"
      ? (reply.openQuestions ?? []).map((question) => `Candidate question: ${question}`) : []),
    // With several ways of answering, the card shows each complete reply under its label to pick from.
    ...(reply.replyOptions?.length && reply.status === "needs_approval"
      ? reply.replyOptions.map((option, index) => `Reply option ${index + 1}, "${option.label}":\n${option.body}`)
      : [reply.body]),
  ].filter(Boolean).join("\n");
}

// A role's emails as just saved, as the chat's mail preview shows them.
const roleEmailsDetail = (block) =>
  block.kind === "role_emails"
    ? [
        block.from && `From: ${block.from}`,
        ...block.emails.map((email, index) =>
          [
            index ? `Follow-up ${index}${email.daysAfter !== undefined ? ` · ${email.daysAfter} days later` : ""}` : "First email",
            `Subject: ${email.subject || "(reply in the first email's thread)"}`,
            email.body,
          ].join("\n"),
        ),
      ].filter(Boolean).join("\n\n")
    : "";
const cardDetails = (message) =>
  (message.blocks ?? [])
    .filter((block) => block.mailReply || !block.status || block.status === "pending" || block.status === "answered")
    .map((block) => roleEmailsDetail(block) || recruiterCardDetail(block))
    .filter(Boolean);
// What a card offers on the page, so a reader of the text transcript knows which buttons exist.
// The newest connect card per service keeps Connect until a sign-in finishes, as the app shows it.
function cardControls(message, newestConnect, chinese) {
  const label = (text) => (chinese ? (ZH_UI.get(text) ?? text) : text);
  const buttons = (labels) => `[buttons: ${labels.map(label).join(" | ")}]`;
  const controls = [];
  for (const block of message.blocks ?? []) {
    if (block.kind !== "ask") continue;
    if (block.connection) {
      if (block.status === "answered" && block.answer === "connected")
        controls.push(`[${label("Connected")}]`);
      else if (newestConnect.has(message.id))
        controls.push(buttons(block.status === "pending" ? ["Connect", "Not now"] : ["Connect"]));
      else controls.push(`[${label("Not now")}]`);
    } else if (block.status === "pending") {
      const actions = (block.actions ?? []).map((action) => action.label);
      controls.push(
        actions.length
          ? buttons(actions)
          : block.requestedSchema
            ? buttons(["Submit"])
            : "[answer box]",
      );
    } else if (block.status === "answered")
      controls.push(
        `[answered: ${(block.actions ?? []).find((a) => a.id === block.answer)?.label ?? block.answer ?? ""}]`,
      );
    else controls.push(`[${label("No longer active")}]`);
  }
  return controls.join(" ");
}
export async function transcripts(rpc, since, chinese = false, includeReplySources = false) {
  const chats = [];
  for (const group of await activeGroupsOf(rpc)) {
    const all = includeReplySources
      ? ((await chatMessages(rpc, { groupId: group.id, includeReplySources: true })) ?? [])
      : await messagesOf(rpc, group.id);
    const newestConnect = new Set();
    const services = new Set();
    for (const message of [...all].reverse()) {
      const ask = (message.blocks ?? []).find((block) => block.kind === "ask" && block.connection);
      if (!ask || services.has(ask.connection.serverId)) continue;
      services.add(ask.connection.serverId);
      newestConnect.add(message.id);
    }
    const messages = all
      .filter(
        (message) =>
          (message.role === "user" || message.role === "bot") &&
          !message.internal && !handoff(message) && Date.parse(message.createdAt) >= since,
      )
      .map((message) => ({
        id: message.id,
        ...(includeReplySources ? { seq: message.seq } : {}),
        ...(includeReplySources && message.role === "bot"
          ? { requestMessageIds: message.requestMessageIds ?? [] }
          : {}),
        // A user-role row written by an agent is a handoff, not the recruiter.
        role: message.role === "user" ? "user" : "bot",
        // The recruiter's message as Kruit forwarded it into a role chat (the role answers there).
        ...(message.role === "user" && message.forwardedFromKruit ? { forwardedFromKruit: true } : {}),
        text: (message.blocks ?? []).some((block) => block.approvalEffectId)
          ? asSeen(botText(message), chinese)
          : botText(message),
        // Kept apart from text: the rule checks read Kruit's own words, not the email it drafted.
        detail: cardDetails(message).join("\n"),
        card: (message.blocks ?? []).some((block) => block.kind === "ask"),
        controls: cardControls(message, newestConnect, chinese),
        sendCard: (message.blocks ?? []).some((block) => block.approvalEffectId),
        // The main chat answers a request by opening the role's card (the 11-27 decision): that
        // card is its reply, with no words of its own.
        roleCard: Boolean(roleLinkOf(message)),
        roleCardTitle: roleLinkOf(message)?.title,
        // Files the message posts, as the page shows them (name only; the content is a record).
        files: (message.blocks ?? []).filter((block) => block.kind === "file").map((block) => block.name),
        ...(includeReplySources && roleLinkOf(message)
          ? { roleCardGroupId: roleLinkOf(message).groupId }
          : {}),
        // The tool steps the message shows, with their structured outcome (a failed step), for
        // the gate's shared-failure stop; never their words.
        steps: (message.blocks ?? [])
          .filter((block) => block.kind === "steps")
          .flatMap((block) => block.steps ?? [])
          .map((step) => ({ label: step.label, failed: step.status === "failed" })),
        at: message.createdAt,
      }));
    chats.push({ group, messages });
  }
  return chats;
}

// The chats a play watches. On an account with hundreds of roles, reading every chat every few
// seconds costs thousands of requests and can use up the deployment's daily request quota. A chat
// is watched once it is created or written in after the play began, works, or waits on the
// recruiter; the Kruit chat always. Without watchFrom, every chat is read.
const watched = new WeakMap();
export function watchFrom(rpc, since, startingGroups = []) {
  watched.set(rpc, { since, ids: new Set(startingGroups), groups: null, listedAt: 0 });
}
const lively = (group, since) =>
  group.id.startsWith("recruiting-global-") ||
  group.working ||
  group.needsInput ||
  Date.parse(group.updatedAt) >= since ||
  Date.parse(group.createdAt) >= since;
export async function activeGroupsOf(rpc, { refresh = false } = {}) {
  const play = watched.get(rpc);
  if (!play) {
    const groups = await groupsOf(rpc);
    follows(rpc, groups);
    return groups;
  }
  // Background polls share the sidebar cache. A new recruiter decision reads current roles.
  const roster = liveOf(rpc);
  if (refresh || roster.rosterChanged || !play.groups || Date.now() - play.listedAt > 30_000) {
    roster.rosterChanged = false;
    play.groups = await groupsOf(rpc);
    play.listedAt = Date.now();
  }
  for (const group of play.groups) if (lively(group, play.since)) play.ids.add(group.id);
  const active = play.groups.filter((group) => play.ids.has(group.id));
  follows(rpc, active);
  return active;
}

export async function stopAll(rpc) {
  // Only a chat that is working or waiting can hold an open card or a run to stop.
  for (const group of (await groupsOf(rpc)).filter((item) => lively(item, Date.now()))) {
    for (const message of await messagesOf(rpc, group.id))
      for (const block of openCards(message)) {
        if (!message.runId || block.input === "secret" || block.connection) continue;
        const answer = block.approvalEffectId
          ? "deny"
          : block.requestedSchema
            ? { action: "decline" }
            : "测试结束，不用继续。";
        await rpc("threads/answer", {
          groupId: group.id,
          runId: message.runId,
          messageId: message.id,
          answer,
        }).catch(() => {});
      }
    await rpc("threads/stop", { groupId: group.id, scope: "all" }).catch(() => {});
  }
}

// New role creates an empty UUID group. A role binding proves creation, not message delivery.
export function isRoleGroup(group) {
  return Boolean(group.id && group.threadId && group.roleId && !group.id.startsWith("recruiting-global-"));
}

export async function roleChats(rpc) {
  return (await groupsOf(rpc)).filter(isRoleGroup);
}
// A one-page PDF of plain ASCII lines, the way a recruiter attaches a JD exported from Word.
export function pdf(lines) {
  const literal = (line) => line.replace(/[\\()]/g, (char) => `\\${char}`);
  const stream = `BT /F1 11 Tf 50 760 Td 14 TL ${lines.map((line) => `(${literal(line)}) '`).join(" ")} ET`;
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
    `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ];
  let body = "%PDF-1.4\n";
  const offsets = objects.map((object, index) => {
    const offset = body.length;
    body += `${index + 1} 0 obj\n${object}\nendobj\n`;
    return offset;
  });
  const xref = body.length;
  body += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const offset of offsets) body += `${String(offset).padStart(10, "0")} 00000 n \n`;
  body += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(body, "latin1");
}

// Files the recruiter attaches as their own bytes: images, archives and Word documents.
const IMAGE_TYPES = {
  png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", webp: "image/webp", gif: "image/gif",
  zip: "application/zip", docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
};

/** The image type a file name says, if it names one. */
export function recruiterImageType(name) {
  return IMAGE_TYPES[name.split(".").pop().toLowerCase()];
}

export function recruiterFile(name, lines) {
  // An image file carries its own bytes (storyFile in simulated-customer.mjs).
  if (lines.image) return { name, mimeType: recruiterImageType(name), buffer: lines.image };
  return name.endsWith(".csv")
    ? { name, mimeType: "text/csv", buffer: Buffer.from(lines.join("\n") + "\n") }
    : { name, mimeType: "application/pdf", buffer: pdf(lines) };
}

/** `uiLocale` is the language the recruiter's screen shows and `timeZone` the device's zone; the web composer sends both with each message. */
export async function send(rpc, groupId, text, file, uiLocale, timeZone) {
  const busy = await working(rpc, groupId);
  // Same calls the web composer makes for an attachment: upload it, then send it with the text.
  const upload = file && recruiterFile(file.name, file.lines);
  const artifactIds = upload
    ? [
        (
          await rpc("artifacts/create", {
            groupId,
            name: upload.name,
            mimeType: upload.mimeType,
            contentBase64: upload.buffer.toString("base64"),
          })
        ).id,
      ]
    : undefined;
  return rpc("threads/send", {
    groupId,
    addressing: "coordinator",
    text,
    ...(uiLocale ? { uiLocale } : {}),
    ...(timeZone ? { timeZone } : {}),
    ...(artifactIds ? { artifactIds } : {}),
    ...(busy ? { interrupt: true } : {}),
  });
}
