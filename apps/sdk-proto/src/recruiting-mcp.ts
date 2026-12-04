import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { SendCardReceipts } from "./send-card-receipts.ts";
import type { RoleMailbox } from "./role-mailbox.ts";
import type { PrismaClient } from "@rakazo/db";
import * as z from "zod";

/** The recruiter's own mail and calendar, as this account has them connected. */
export type MailSide = {
  base: string;
  sender: string;
  connected(): boolean;
  blip(): boolean;
  calendarConnected(): boolean;
  onCampaign?(campaignId: string, roleId: string): Promise<void> | void;
  roleMailbox?: RoleMailbox;
  sendReceipts?: SendCardReceipts;
  /** Calls a tool on the recruiter's connected calendar (its MCP server). */
  calendar(tool: string, args: unknown): Promise<unknown>;
};

export type RoleRef = {
  roleId: string;
  spaceId: string;
  userId: string;
  readSource?(artifactId: string): Promise<unknown>;
  /** The recruiter's Connect card for Gmail or Calendar; resolves true once they connected it. */
  requestConnection?(service: "gmail" | "calendar", reason: string): Promise<unknown>;
};
/**
 * The account's main conversation: reads across the account's roles, opens a role, and gives a
 * request to a role's own conversation. Opening and handing over are the host's (the session per
 * role lives there), so they come in as callbacks.
 */
export type AccountRef = {
  spaceId: string;
  userId: string;
  newRole(title: string): Promise<{ roleId: string }>;
  delegate?(roleId: string, message: string): void;
};

/**
 * The recruiting business tools as one standalone MCP server over streamable HTTP, so any harness
 * (Claude Agent SDK, OpenAI Agents SDK, ...) connects to the same tools. One URL per role:
 * `<base>/role/<roleId>/mcp`, with the role's bearer token; the role row fixes the account.
 * The tools only store what the agent passes, in the product's existing tables; matching and
 * grading stay with the people search (P2).
 */
export async function startRecruitingMcp(prisma: PrismaClient, mail: MailSide) {
  const tokens = new Map<string, RoleRef>();
  const accounts = new Map<string, AccountRef>();
  const server = createServer(async (req, res) => {
    const bearer = String(req.headers.authorization ?? "").replace(/^Bearer /, "");
    const match = req.url?.match(/^\/role\/([^/]+)\/(mcp|mail)$/);
    const role = match ? tokens.get(bearer) : undefined;
    const account = req.url?.startsWith("/account/mcp") ? accounts.get(bearer) : undefined;
    if (!account && (!match || !role || role.roleId !== match[1])) {
      res.writeHead(401).end();
      return;
    }
    if (match?.[2] === "mail" && (!role || !mail.roleMailbox?.belongsTo(role) || !mail.connected())) {
      res.writeHead(403).end(); return;
    }
    const mcp = account ? accountTools(prisma, account, mail) : match?.[2] === "mail"
      ? roleMailTools(mail.roleMailbox!, role!.roleId) : recruitingTools(prisma, role as RoleRef, mail);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on("close", () => {
      transport.close();
      mcp.close();
    });
    await mcp.connect(transport);
    await transport.handleRequest(req, res);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    base,
    close: () => server.close(),
    /** The MCP endpoint and bearer token for the account's main conversation. */
    forAccount(account: AccountRef) {
      const token = randomUUID();
      accounts.set(token, account);
      return { url: `${base}/account/mcp`, token };
    },
    /** The MCP endpoint and bearer token for one role's conversation. */
    forRole(role: RoleRef) {
      const token = randomUUID();
      tokens.set(token, role);
      return { url: `${base}/role/${role.roleId}/mcp`, mailUrl: `${base}/role/${role.roleId}/mail`, token };
    },
  };
}

function registerSendReceipts(server: McpServer, receipts: SendCardReceipts | undefined, scope: AccountRef | RoleRef) {
  if (!receipts?.belongsTo(scope)) return;
  server.registerTool("read_send_receipts", { description: "Read the original human answer to a send card, its decision, exact draft and verified mailbox deliveries. Each result is for that tool call only.",
    inputSchema: { recipient: z.string().optional() } }, async ({ recipient }) => text(await receipts.read("roleId" in scope ? scope.roleId : undefined, recipient)));
}

function roleMailTools(mail: RoleMailbox, roleId: string) {
  const server = new McpServer({ name: "mail", version: "0.1.0" });
  server.registerTool("list_emails", {
    description: "Read this role's correspondence and the incoming messages the recruiter assigned to it, newest first.",
    inputSchema: { campaign_id: z.string().optional(), lead: z.string().optional(), eaccount: z.string().optional(),
      search: z.string().optional(), limit: z.string().optional(), starting_after: z.string().optional() },
  }, async args => text(await mail.select(roleId, Object.fromEntries(Object.entries(args).filter((entry): entry is [string, string] => typeof entry[1] === "string")))));
  server.registerTool("get_email", { description: "Read a message from this role by its provider ID.", inputSchema: { id: z.string() } },
    async ({ id }) => text(await mail.get(roleId, id)));
  server.registerTool("reply_to_email", { description: "Reply to an incoming email of this role in the same thread. Requires the recruiter's approval.",
    inputSchema: { reply_to_uuid: z.string(), eaccount: z.string(), subject: z.string(), body_text: z.string() } },
    async args => text(await mail.reply(roleId, args)));
  return server;
}

function recruitingTools(
  prisma: PrismaClient,
  role: RoleRef,
  mail: MailSide,
) {
  const linkedinKey = (url: string) => {
    const path = new URL(url).pathname.replace(/\/+$/, "").toLowerCase();
    return `linkedin:${path}`;
  };
  const server = new McpServer({ name: "recruiting", version: "0.1.0" });
  const tool = (name: string, description: string, shape: z.ZodRawShape, run: (args: any) => Promise<unknown>) =>
    server.registerTool(name, { description, inputSchema: shape }, run as never);
  if (role.readSource) {
    const read = role.readSource;
    tool("artifact_read", "Read the original recruiter request and attached text for the source:<UUID> Kruit delegated to this role. Pass its UUID.",
      { artifactId: z.string().uuid() }, async ({ artifactId }) => text(await read(artifactId)));
  }
  registerSendReceipts(server, mail.sendReceipts, role);
  const lookups = emailLookups(role.roleId);
  {
    [
      tool(
        "recruiting_role",
        "Save this role's title and requirements on the person, each statement in the recruiter's or the JD's own words, with priority hard unless they called it a nice-to-have. Read returns what is saved.",
        {
          operation: z.enum(["read", "update"]),
          title: z.string().optional(),
          requirements: z
            .array(z.object({ statement: z.string(), priority: z.enum(["hard", "soft"]) }))
            .optional(),
          facts: z.record(z.string(), z.string()).optional().describe("Pay, work mode and other facts not about the person"),
        },
        async (args) => {
          const saved = await prisma.recruitingRole.findFirstOrThrow({
            where: { id: role.roleId, spaceId: role.spaceId, userId: role.userId },
            include: { currentRevision: true },
          });
          if (args.operation === "update") {
            // Revisions are append-only in the schema: a save is the next revision.
            const next = randomUUID();
            await prisma.$transaction(async (tx) => {
              await tx.recruitingRoleRevision.create({
                data: {
                  id: next,
                  roleId: saved.id,
                  revision: saved.revision + 1,
                  criteria: (args.requirements ?? saved.currentRevision.criteria) as never,
                  brief: (args.facts ? { fields: args.facts } : (saved.currentRevision.brief ?? undefined)) as never,
                  sourceRefs: saved.currentRevision.sourceRefs as never,
                  preferences: saved.currentRevision.preferences as never,
                  definitionQuestions: saved.currentRevision.definitionQuestions as never,
                },
              });
              await tx.recruitingRole.update({
                where: { id: saved.id },
                data: { title: args.title ?? saved.title, revision: saved.revision + 1, currentRevisionId: next },
              });
            });
          }
          const now = await prisma.recruitingRole.findFirstOrThrow({
            where: { id: saved.id },
            include: { currentRevision: true },
          });
          return text({ title: now.title, requirements: now.currentRevision.criteria, facts: now.currentRevision.brief });
        },
      ),
      tool(
        "calibration_round",
        "Show the recruiter a round: the people the search returned, each with the search's own grade and its one-line reason. Saves them to the role's Results; anyone already shown on this role is refused (one LinkedIn URL is one person).",
        {
          people: z.array(
            z.object({
              name: z.string(),
              linkedinUrl: z.string().url(),
              headline: z.string().optional(),
              grade: z.string().describe("The search's grade, as returned"),
              why: z.string(),
            }),
          ),
        },
        async ({ people }) => {
          const keys = people.map((p) => linkedinKey(p.linkedinUrl));
          const shown = new Set(
            (await prisma.recruitingCalibrationRound.findMany({ where: { roleId: role.roleId } })).flatMap(
              (r) => r.candidateKeys,
            ),
          );
          const repeats = keys.filter((k) => shown.has(k));
          if (repeats.length) return text({ error: "already shown on this role", repeats }, true);
          if (new Set(keys).size !== keys.length) return text({ error: "same person twice in this round" }, true);
          for (const [i, person] of people.entries())
            await prisma.recruitingCandidate.upsert({
              where: { roleId_candidateKey: { roleId: role.roleId, candidateKey: keys[i] } },
              create: {
                roleId: role.roleId,
                candidateKey: keys[i],
                grade: person.grade,
                consideration: { name: person.name, headline: person.headline, why: person.why, url: person.linkedinUrl },
              },
              update: {},
            });
          const round = (await prisma.recruitingCalibrationRound.count({ where: { roleId: role.roleId } })) + 1;
          await prisma.recruitingCalibrationRound.create({
            data: { roleId: role.roleId, round, candidateKeys: keys, effectId: randomUUID() },
          });
          const counted = shown.size + keys.length;
          return text({ round, shown: keys.length, counted });
        },
      ),
      tool(
        "add_people",
        "Save people the recruiter gave you (by name with their LinkedIn URL or email) to this role's Results, so they can be emailed, put on hold or passed. Saving is not a round and gives no grade.",
        { people: z.array(z.object({ name: z.string(), email: z.string().optional(), linkedinUrl: z.string().optional(), headline: z.string().optional() })).min(1) },
        async ({ people }) => {
          const saved = [];
          for (const p of people) {
            if (!p.email && !p.linkedinUrl) return text({ error: `${p.name}: give an email or a LinkedIn URL` }, true);
            const key = p.linkedinUrl ? linkedinKey(p.linkedinUrl.startsWith("http") ? p.linkedinUrl : `https://${p.linkedinUrl}`) : `email:${p.email!.toLowerCase()}`;
            await prisma.recruitingCandidate.upsert({
              where: { roleId_candidateKey: { roleId: role.roleId, candidateKey: key } },
              create: { roleId: role.roleId, candidateKey: key, consideration: { name: p.name, email: p.email, url: p.linkedinUrl, headline: p.headline } as never },
              update: {},
            });
            saved.push({ name: p.name, candidateKey: key });
          }
          return text({ saved });
        },
      ),
      tool(
        "recruiting_feedback",
        "Record the recruiter's own decision or feedback, in their words. target candidate: operation hold (pause consideration), pass (stop for this role), resume (undo a hold or pass), feedback (a remark about these people); candidateKeys are the people's saved keys, LinkedIn URLs, emails or full names. target round: operation approve when the recruiter accepts this round and wants more like it. It never changes requirements (that is recruiting_role) and never sends anything.",
        {
          target: z.enum(["candidate", "round"]),
          operation: z.enum(["hold", "pass", "resume", "feedback", "approve"]),
          candidateKeys: z.array(z.string()).optional(),
          words: z.string().describe("The recruiter's own words"),
        },
        async ({ target, operation, candidateKeys, words }) => {
          if (target === "round") return text({ recorded: true, target, operation });
          const all = await prisma.recruitingCandidate.findMany({ where: { roleId: role.roleId } });
          const match = (ref: string) =>
            all.find((c) => c.candidateKey === ref || (ref.includes("linkedin.com") && c.candidateKey === linkedinKey(ref.startsWith("http") ? ref : `https://${ref}`)) || String((c.consideration as { name?: string } | null)?.name ?? "").toLowerCase() === ref.toLowerCase() || String((c.consideration as { email?: string } | null)?.email ?? "").toLowerCase() === ref.toLowerCase());
          const recorded: string[] = [];
          const unknown: string[] = [];
          for (const ref of candidateKeys ?? []) {
            const c = match(ref);
            if (!c) {
              unknown.push(ref);
              continue;
            }
            const decision = operation === "resume" ? null : operation === "feedback" ? ((c.verdict as { decision?: string } | null)?.decision ?? null) : operation;
            await prisma.recruitingCandidate.update({ where: { roleId_candidateKey: { roleId: c.roleId, candidateKey: c.candidateKey } }, data: { verdict: { decision, words, at: new Date().toISOString() } as never } });
            recorded.push(String((c.consideration as { name?: string } | null)?.name ?? c.candidateKey));
          }
          return text({ recorded, unknown, operation });
        },
      ),
      tool(
        "recruiting_scheduling",
        "Book an interview on the recruiter's connected Google Calendar; this is the only way to book. operation prepare: the candidate {name, email, timeZone}, the interviewer {name, email, timeZone}, the agreed start (ISO with offset), lengthInMinutes, a title and the invitation's description; a changed plan is a new prepare; returns a planId. operation read: this conversation's plans. operation book with planId: books the plan's exact time and people after the recruiter confirms on a card.",
        {
          operation: z.enum(["prepare", "read", "book"]),
          planId: z.string().optional(),
          candidate: z.object({ name: z.string(), email: z.string(), timeZone: z.string() }).optional(),
          interviewer: z.object({ name: z.string(), email: z.string().optional(), timeZone: z.string() }).optional(),
          start: z.string().optional(),
          lengthInMinutes: z.number().int().optional(),
          title: z.string().optional(),
          description: z.string().optional().describe("The invitation's text, as the attendees will read it"),
        },
        async (args) => {
          if (!mail.calendarConnected()) return text({ error: "the recruiter's Google Calendar is not connected" }, true);
          const plans = schedulingPlans(role.roleId);
          if (args.operation === "read") return text({ plans: [...plans.values()] });
          if (args.operation === "prepare") {
            if (!args.candidate || !args.interviewer || !args.start || !args.lengthInMinutes) return text({ error: "prepare needs candidate, interviewer, start and lengthInMinutes" }, true);
            const planId = randomUUID().slice(0, 8);
            const end = new Date(new Date(args.start).getTime() + args.lengthInMinutes * 60000).toISOString();
            plans.set(planId, { planId, status: "prepared", title: args.title ?? `Interview: ${args.candidate.name}`, description: args.description, candidate: args.candidate, interviewer: args.interviewer, start: args.start, end, lengthInMinutes: args.lengthInMinutes });
            return text(plans.get(planId));
          }
          const plan = args.planId ? plans.get(args.planId) : undefined;
          if (!plan) return text({ error: "no such plan" }, true);
          if (plan.status === "booked") return text({ error: "already booked", plan }, true);
          if (mail.blip()) return text({ error: "fetch failed: connect ETIMEDOUT (the calendar did not answer)" }, true);
          const created = await mail.calendar("create_event", {
            summary: plan.title,
            description: plan.description,
            startTime: plan.start,
            endTime: plan.end,
            timeZone: plan.interviewer.timeZone,
            attendeeEmails: [plan.candidate.email, ...(plan.interviewer.email ? [plan.interviewer.email] : [])],
          });
          plan.status = "booked";
          return text({ booked: true, plan, event: created });
        },
      ),
      tool(
        "ensure_sender",
        "Read which mailbox sends for this role: sendsFrom outreach_mailbox (the connected sending mailbox) or none (nothing connected yet).",
        { operation: z.enum(["read"]) },
        async () => text({ sendsFrom: mail.connected() ? "outreach_mailbox" : "none", sender: mail.connected() ? mail.sender : null }),
      ),
      tool(
        "pause_campaign",
        "Stop outreach. With email: never email that person again from this role's sends (do not contact), and stop their pending follow-ups. With campaignId: pause that whole campaign. allow_again with email lifts a do-not-contact; allow_again with campaignId resumes the paused campaign.",
        { email: z.string().optional(), campaignId: z.string().optional(), allow_again: z.boolean().optional() },
        async ({ email, campaignId, allow_again }) => {
          const blocked = doNotContact(role.roleId);
          if (email) {
            if (allow_again) blocked.delete(email.toLowerCase());
            else blocked.add(email.toLowerCase());
            return text({ email, doNotContact: !allow_again });
          }
          if (!campaignId) return text({ error: "give an email or a campaignId" }, true);
          const r = await fetch(`${mail.base}/instantly/api/v2/campaigns/${campaignId}/${allow_again ? "activate" : "pause"}`, { method: "POST", headers: { authorization: "Bearer emulated", "content-type": "application/json" }, body: "{}" });
          if (!r.ok) return text({ error: await r.text() }, true);
          return text({ campaignId, paused: !allow_again });
        },
      ),
      tool(
        "find_emails",
        "Look up work emails for people by their LinkedIn URL. A saved lookup is reused. This test mailbox accepts the internal addresses returned in found; give the recruiter the returned address. Deliverability outside the test mailbox is unverified.",
        { people: z.array(z.object({ name: z.string(), linkedinUrl: z.string() })).min(1) },
        async ({ people }) => {
          const found = [];
          for (const person of people) {
            const key = linkedinKey(person.linkedinUrl.startsWith("http") ? person.linkedinUrl : `https://${person.linkedinUrl}`);
            const earlier = lookups.get(key);
            // The email-lookup service is emulated here: an internal test inbox per person.
            const email = earlier ?? `${key.split("/").pop()}@branch-mail.example.test`;
            lookups.set(key, email);
            const saved = await prisma.recruitingCandidate.findUnique({ where: { roleId_candidateKey: { roleId: role.roleId, candidateKey: key } } });
            if (saved) await prisma.recruitingCandidate.update({ where: { roleId_candidateKey: { roleId: saved.roleId, candidateKey: saved.candidateKey } }, data: { consideration: { ...(saved.consideration as object), email } as never } });
            found.push({ name: person.name, email, fromEarlierLookup: Boolean(earlier) });
          }
          return text({ found });
        },
      ),
      tool(
        "request_connection",
        "Show the recruiter the Connect card for their Gmail (sending and replies) or their Google Calendar (bookings), with your one-line reason. Returns whether they connected it; a card they answered by typing stays open (cardStillOpen) until they press it, and then its tools are yours.",
        { provider: z.enum(["gmail", "calendar"]), reason: z.string() },
        async ({ provider, reason }) => text({ provider, ...((await role.requestConnection?.(provider, reason)) ?? { connected: false }) }),
      ),
      tool(
        "recruiting_candidates",
        "This role's saved people (name, headline, grade, reason, LinkedIn, email when found), 10 per page, with the total.",
        { cursor: z.number().int().optional() },
        async ({ cursor }) => {
          const skip = cursor ?? 0;
          const people = await prisma.recruitingCandidate.findMany({ where: { roleId: role.roleId }, orderBy: { candidateKey: "asc" }, skip, take: 10 });
          const total = await prisma.recruitingCandidate.count({ where: { roleId: role.roleId } });
          return text({ total, people: people.map((p) => ({ ...(p.consideration as object), grade: p.grade })), nextCursor: skip + 10 < total ? skip + 10 : null });
        },
      ),
      tool(
        "send_outreach",
        "Send an outreach email to candidates from the recruiter's sending mailbox. The recruiter confirms the exact recipients, subject and body on a card before it goes out.",
        {
          recipients: z.array(z.object({ email: z.string().email(), name: z.string() })).min(1),
          subject: z.string(),
          body: z.string(),
        },
        async ({ recipients, subject, body }) => {
          const blocked = recipients.filter((r) => doNotContact(role.roleId).has(r.email.toLowerCase()));
          if (blocked.length) return text({ error: "do not contact", recipients: blocked.map((r) => r.email) }, true);
          if (!mail.connected()) return text({ error: "no sending mailbox is connected" }, true);
          if (mail.blip()) return text({ error: "fetch failed: connect ETIMEDOUT (the mail service did not answer)" }, true);
          const api = `${mail.base}/instantly/api/v2`;
          const post = async (path: string, payload: unknown) => {
            const r = await fetch(`${api}${path}`, {
              method: "POST",
              headers: { "content-type": "application/json", authorization: "Bearer emulated" },
              body: JSON.stringify(payload),
            });
            if (!r.ok) throw new Error(`${path} ${r.status} ${await r.text()}`);
            return (await r.json()) as Record<string, unknown>;
          };
          const campaign = await post("/campaigns", {
            name: `role ${role.roleId} outreach ${new Date().toISOString()}`,
            email_list: [mail.sender],
            sequences: [{ steps: [{ type: "email", delay: 0, variants: [{ subject, body }] }] }],
          });
          await mail.onCampaign?.(String(campaign.id), role.roleId);
          await post("/leads/add", {
            campaign_id: campaign.id,
            leads: recipients.map((r) => ({ email: r.email, first_name: r.name.split(" ")[0], last_name: r.name.split(" ").slice(1).join(" ") })),
          });
          await post(`/campaigns/${campaign.id}/activate`, {});
          const sent = await fetch(`${api}/emails?campaign_id=${campaign.id}`, {
            headers: { authorization: "Bearer emulated" },
          }).then((r) => r.json() as Promise<{ items: Array<Record<string, unknown>> }>);
          return text({ campaignId: campaign.id, sent: sent.items.map((e) => ({ id: e.id, to: e.lead, subject: e.subject })) });
        },
      ),
    ];
  }
  return server;
}

const lookupsByRole = new Map<string, Map<string, string>>();
type Plan = { planId: string; status: string; title: string; description?: string; candidate: { name: string; email: string; timeZone: string }; interviewer: { name: string; email?: string; timeZone: string }; start: string; end: string; lengthInMinutes: number };
const plansByRole = new Map<string, Map<string, Plan>>();
/** A prepared plan, for the host's booking card (the exact time and people being approved). */
export const planFor = (roleId: string, planId: string) => plansByRole.get(roleId)?.get(planId);
const schedulingPlans = (roleId: string) => plansByRole.get(roleId) ?? plansByRole.set(roleId, new Map()).get(roleId)!;
const blockedByRole = new Map<string, Set<string>>();
const doNotContact = (roleId: string) => blockedByRole.get(roleId) ?? blockedByRole.set(roleId, new Set()).get(roleId)!;
const emailLookups = (roleId: string) => lookupsByRole.get(roleId) ?? lookupsByRole.set(roleId, new Map()).get(roleId)!;

function accountTools(prisma: PrismaClient, account: AccountRef, mail: MailSide) {
  const server = new McpServer({ name: "recruiting", version: "0.1.0" });
  const tool = (name: string, description: string, shape: z.ZodRawShape, run: (args: any) => Promise<unknown>) =>
    server.registerTool(name, { description, inputSchema: shape }, run as never);
  const mine = { spaceId: account.spaceId, userId: account.userId };
  registerSendReceipts(server, mail.sendReceipts, account);
  tool(
    "recruiting_candidates",
    "Read the recruiter's roles. operation roles: every role with its title, whether it is archived, saved requirements and how many people its Results hold. operation list: one role's saved people (name, headline, grade, reason, LinkedIn, email when found), 10 per page.",
    { operation: z.enum(["roles", "list"]), roleId: z.string().optional(), cursor: z.number().int().optional() },
    async ({ operation, roleId, cursor }) => {
      if (operation === "roles") {
        const roles = await prisma.recruitingRole.findMany({ where: mine, include: { currentRevision: true }, orderBy: { title: "asc" } });
        const counts = await prisma.recruitingCandidate.groupBy({ by: ["roleId"], where: { roleId: { in: roles.map((r) => r.id) } }, _count: true });
        return text(roles.map((r) => ({ roleId: r.id, title: r.title, archived: Boolean(r.archivedAt), requirements: r.currentRevision.criteria, people: counts.find((c) => c.roleId === r.id)?._count ?? 0 })));
      }
      const role = await prisma.recruitingRole.findFirst({ where: { ...mine, id: roleId } });
      if (!role) return text({ error: "no such role" }, true);
      const skip = cursor ?? 0;
      const people = await prisma.recruitingCandidate.findMany({ where: { roleId: role.id }, orderBy: { candidateKey: "asc" }, skip, take: 10 });
      const total = await prisma.recruitingCandidate.count({ where: { roleId: role.id } });
      return text({ role: role.title, total, people: people.map((p) => ({ ...(p.consideration as object), grade: p.grade })), nextCursor: skip + 10 < total ? skip + 10 : null });
    },
  );
  tool(
    "recruiting_mail",
    "Read the mail between the recruiter's sending mailbox and candidates, across all roles: each email's direction (sent, received reply, our reply), address, subject and time, newest first.",
    { limit: z.number().int().optional() },
    async ({ limit }) => {
      if (!mail.connected()) return text({ connected: false, emails: [] });
      const r = (await fetch(`${mail.base}/instantly/api/v2/emails?eaccount=${encodeURIComponent(mail.sender)}&limit=${limit ?? 50}`, { headers: { authorization: "Bearer emulated" } }).then((x) => x.json())) as { items: Array<Record<string, unknown>> };
      return text({ connected: true, emails: r.items.filter(e => e.eaccount === mail.sender).map((e) => ({ id: e.id, direction: ({ 1: "sent", 2: "received", 3: "our reply" } as Record<number, string>)[Number(e.ue_type)] ?? "sent", address: e.lead, subject: e.subject, at: e.timestamp_created })) });
    },
  );
  tool(
    "archive_role",
    "Archive a role (archived true) or bring it back (archived false). Its people, rounds and conversation are kept either way.",
    { roleId: z.string(), archived: z.boolean() },
    async ({ roleId, archived }) => {
      const role = await prisma.recruitingRole.findFirst({ where: { ...mine, id: roleId } });
      if (!role) return text({ error: "no such role" }, true);
      await prisma.recruitingRole.update({ where: { id: role.id }, data: { archivedAt: archived ? new Date() : null } });
      return text({ role: role.title, archived, people: await prisma.recruitingCandidate.count({ where: { roleId: role.id } }) });
    },
  );
  tool("new_role", "Open a new role with its own conversation, under a short title.", { title: z.string() }, async ({ title }) => {
    const { roleId } = await account.newRole(title);
    return text({ ok: true, roleId, title });
  });
  const delegate = account.delegate;
  if (delegate) tool(
    "delegate_work",
    "Give a request to a role's own conversation, with the recruiter's words as written. The role does the work in its conversation, and its final answer comes back here once.",
    { roleId: z.string(), message: z.string() },
    async ({ roleId, message }) => {
      const role = await prisma.recruitingRole.findFirst({ where: { ...mine, id: roleId } });
      if (!role) return text({ error: "no such role" }, true);
      delegate(role.id, message);
      return text({ ok: true, role: role.title });
    },
  );
  return server;
}

function text(value: unknown, isError = false) {
  return { content: [{ type: "text" as const, text: JSON.stringify(value) }], ...(isError ? { isError } : {}) };
}
