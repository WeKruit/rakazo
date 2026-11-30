import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { PrismaClient } from "@rakazo/db";
import * as z from "zod";

export type RoleRef = { roleId: string; spaceId: string; userId: string };

/**
 * The recruiting business tools as one standalone MCP server over streamable HTTP, so any harness
 * (Claude Agent SDK, OpenAI Agents SDK, ...) connects to the same tools. One URL per role:
 * `<base>/role/<roleId>/mcp`, with the role's bearer token; the role row fixes the account.
 * The tools only store what the agent passes, in the product's existing tables; matching and
 * grading stay with the people search (P2).
 */
export async function startRecruitingMcp(prisma: PrismaClient, mail: { base: string; sender: string }) {
  const tokens = new Map<string, RoleRef>();
  const server = createServer(async (req, res) => {
    const match = req.url?.match(/^\/role\/([^/]+)\/mcp/);
    const role = match ? tokens.get(String(req.headers.authorization ?? "").replace(/^Bearer /, "")) : undefined;
    if (!match || !role || role.roleId !== match[1]) {
      res.writeHead(401).end();
      return;
    }
    const mcp = recruitingTools(prisma, role, mail);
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
    /** The MCP endpoint and bearer token for one role's conversation. */
    forRole(role: RoleRef) {
      const token = randomUUID();
      tokens.set(token, role);
      return { url: `${base}/role/${role.roleId}/mcp`, token };
    },
  };
}

function recruitingTools(
  prisma: PrismaClient,
  role: RoleRef,
  mail: { base: string; sender: string },
) {
  const linkedinKey = (url: string) => {
    const path = new URL(url).pathname.replace(/\/+$/, "").toLowerCase();
    return `linkedin:${path}`;
  };
  const server = new McpServer({ name: "recruiting", version: "0.1.0" });
  const tool = (name: string, description: string, shape: z.ZodRawShape, run: (args: any) => Promise<unknown>) =>
    server.registerTool(name, { description, inputSchema: shape }, run as never);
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
        "send_outreach",
        "Send an outreach email to candidates from the recruiter's sending mailbox. The recruiter confirms the exact recipients, subject and body on a card before it goes out.",
        {
          recipients: z.array(z.object({ email: z.string().email(), name: z.string() })).min(1),
          subject: z.string(),
          body: z.string(),
        },
        async ({ recipients, subject, body }) => {
          if (!mail.sender) return text({ sent: [], error: "This account has no sending mailbox connected." }, true);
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

function text(value: unknown, isError = false) {
  return { content: [{ type: "text" as const, text: JSON.stringify(value) }], ...(isError ? { isError } : {}) };
}
