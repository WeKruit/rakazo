import type { RoleSource } from "./claude-role-opening.js";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import type {
  AgentDefinition,
  HookCallback,
  PreToolUseHookInput,
} from "@anthropic-ai/claude-agent-sdk";
import { z } from "zod";
import { createSdkMcpServer } from "@anthropic-ai/claude-agent-sdk";
import { getLogger, runWithLogContext } from "@rakazo/logging";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { CallToolResult, Tool } from "@modelcontextprotocol/sdk/types.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  ListToolsResultSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { RECRUITING_DEFAULT_BOTS, RECRUITING_SHARED_INSTRUCTIONS } from "@rakazo/core";
import { RECRUITING_SEARCH_TARGET_MAX, toolOperations, type JsonValue, type ToolResult } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import { readSentPeople } from "@rakazo/domain/outreach"
import { recruitingSendReceipts } from "@rakazo/domain/mail"
import { reserveSessionSeqs } from "@rakazo/domain/conversations";
import { formatAgentSkillsListing, skillNameAtLocation, skillsForAgent } from "@rakazo/adapters/modules/agent-skills";
import { pausedApprovalEffectId } from "@rakazo/adapters/modules/approval-effect";
import { parseConnectorToolArgs } from "@rakazo/adapters/modules/lazy-tool-catalog";
import type { openClaudePeer } from "./claude-peers.js";
import type { ApprovedCallOutcome } from "./session-host.js";
import type { ClaudeRecruitingConfig } from "./session-load.js";
import { senderNames } from "../tools/card-sender-names.js";
import { CARD_TOOL_NAMES } from "./session-tools.js";
import { cancelUnavailableApproval } from "./session-driver.js";
import { toolResultError } from "./tool-result-error.js";
import { toolCatalogDigest } from "./claude-tool-refresh.js";
import { queuedApprovalEffectId } from "../../tools/_kit/confirmation.js";
import type { ToolDefinition, ToolScope } from "../../tools/_kit/contract.js";

/** Native discovery and the permission hook must agree on which assigned tools a specialist can read. */
export function specialistReadAccess(
  bot: (typeof RECRUITING_DEFAULT_BOTS)[number],
  definition: ToolDefinition | undefined,
): boolean | readonly string[] {
  if (!definition || bot.key === "main") return false;
  if (definition.family === "connector") {
    if (definition.effect !== "read") return false;
    if (bot.key === "sourcer") return definition.exposedGroup === "people_search";
    return (
      bot.key === "outreach" &&
      (definition.exposedGroup === "mail" || definition.exposedGroup === "contacts")
    );
  }
  if (!(bot.tools as readonly string[]).includes(definition.name)) return false;
  return definition.effect === "read" || definition.readOperations || false;
}

/** Every specialist is private to the agent that runs it: the recruiter talks to one assistant
 * (stage 12-18: a live line read "请 Outreach 起草"). The SDK shows this description in the
 * Agent tool's list, where the agent learns the name. */
const PRIVATE_SPECIALIST = "Private helper: the recruiter sees one assistant and never this helper or its name.";

/** The SDK preloads AgentDefinition.skills bodies. Specialists instead discover the
 * assigned catalog and read the selected SKILL.md with the existing product read_file. */
export function claudeRecruitingSpecialists(
  config: ClaudeRecruitingConfig,
): Record<string, AgentDefinition> {
  return Object.fromEntries(
    RECRUITING_DEFAULT_BOTS.filter((bot) => bot.key !== "main").map((bot) => {
      const skills = skillsForAgent(config.skills, bot);
      const catalog = formatAgentSkillsListing(skills);
      const available = config.toolSet.tools.flatMap(({ name }) => {
        const access = specialistReadAccess(bot, config.toolSet.byName.get(config.storedToolName(name)));
        return access ? [{ name, access }] : [];
      });
      const readsReceipts = bot.key === "outreach" || bot.key === "scheduling";
      const restricted = available.flatMap(({ name, access }) =>
        typeof access === "boolean" ? [] : [name + ": " + access.join(", ")],
      );
      return [
        bot.key,
        {
          description: `${bot.description} ${PRIVATE_SPECIALIST}`,
          prompt: [
            RECRUITING_SHARED_INSTRUCTIONS,
            bot.instructions,
            restricted.length > 0 && "Permitted operations on mixed tools:\n" + restricted.join("\n"),
            catalog && "Use mcp__recruiting__read_file to read a listed skill at its location.",
            catalog,
          ]
            .filter(Boolean)
            .join("\n\n"),
          model: "inherit",
          tools: [...available.map(({ name }) => PREFIX + name), ...(readsReceipts ? [`${PREFIX}read_send_receipts`] : [])],
        },
      ];
    }),
  );
}

const PREFIX = "mcp__recruiting__";
// Hand-offs between conversations are native SendMessage. stop_work stays: it ends this
// conversation's own searches and request (like Claude Code's TaskStop), which no native tool reaches.
const PEER_TOOLS = new Set(["delegate_work", "wait_for_work"]);
/**
 * The tools every turn uses, sent with each request. Every other recruiting tool stays deferred and
 * the agent loads it with the SDK's tool search when a request needs it
 * (code.claude.com/docs/en/agent-sdk/tool-search: definitions are withheld by default; `alwaysLoad`
 * exempts a tool).
 */
const ALWAYS_LOADED = new Set([
  "recruiting_role",
  "recruiting_candidates",
  "ask_user",
  "message_user",
  "memory",
  "artifact_read",
]);

export interface ClaudeCardAnswer {
  stopReceiptId?: string;
  typed?: boolean;
  /** The recruiter's message that answered the card by typing. */
  messageId?: string;
  toolCallId?: string;
  effectId?: string;
  approved?: boolean;
  text?: string;
  result?: Record<string, unknown>;
  approvedDraft?: Record<string, unknown>;
  roleInbox?: unknown;
  recruiterHistory?: unknown;
}

const questionResolution = z.strictObject({
  recruiterMessageId: z.string().min(1).optional(),
  answered: z.array(z.string().min(1)).optional(),
  superseded: z.array(z.string().min(1)).optional(),
});

export interface ClaudeToolRun {
  id: string;
  signal: AbortSignal;
  answer?: ClaudeCardAnswer;
  /** The earlier recruiter message Kruit named, when it is one in this conversation before the current one. */
  earlierMaterial(currentId: string, earlierId: string): Promise<string | undefined>;
  /** The request behind the question this recruiter message answers, if it answers one. */
  openingBrief(source: { messageId: string; originalRequestId?: string | null }): Promise<string | undefined>;
  runApproved(effectId: string): Promise<ApprovedCallOutcome>;
  recordRecruiterDecision(): Promise<void>;
  resolveQuestions(input: { messageId: string; cardIds: string[]; superseded: string[] }): Promise<boolean>;
  pauseApproval(effectId: string): Promise<void>;
  showRole(
    role: { groupId: string; title: string; openingRequestMessageId?: string },
    clientNonce?: string,
  ): Promise<unknown>;
  started(name: string, id: string, args: Record<string, unknown>): Promise<void>;
  ended(name: string, id: string, output: ToolResult<unknown>, error: boolean): Promise<void>;
}

/**
 * A bare "Resource not found" names nothing the agent can act on (no-blocks audit 12-20: 157 call
 * sites throw it). The same refusal, with the tool, operation and the ids the call gave.
 */
export async function namedNotFound<T>(
  name: string,
  args: Record<string, unknown>,
  run: () => Promise<T>,
): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof Error && error.message === "Resource not found") {
      // Report scalar record identifiers only. An arbitrary *Key may be a credential.
      const ids = Object.entries(args)
        .filter(([key, value]) =>
          typeof value === "string" &&
          (key === "id" || key.endsWith("Id") || key.endsWith("_id") ||
            key.endsWith("_uuid") || key === "candidateKey" || key === "personKey"),
        )
        .map(([key, value]) => `${key} ${JSON.stringify(value)}`)
        .join(", ");
      const operation = typeof args.operation === "string" ? ` ${args.operation}` : "";
      error.message = `Not found: ${name}${operation}${ids ? " named " + ids : ""}. Check the current scope and look up the record again before retrying.`;
    }
    throw error;
  }
}

/** Facts only: why a second card in one step was refused. */
const ONE_CARD_PER_STEP =
  "Not sent and no card opened: an approval card pauses a step only when it is that step's single tool call, and this step also made another card call.";

function converted(
  output: ToolResult<unknown>,
  shown: (text: string) => string = (text) => text,
): CallToolResult {
  const content = output.content.map((block) =>
    block.type === "image"
      ? { type: "image" as const, data: block.data, mimeType: block.mimeType }
      : { type: "text" as const, text: shown(block.text) },
  );
  return {
    content,
    ...(toolResultError(output) === undefined ? {} : { isError: true }),
  };
}

export function createClaudeToolServer(
  config: ClaudeRecruitingConfig,
  db: PrismaClient,
  fence: number,
  active: () => Promise<ClaudeToolRun>,
  peer: Awaited<ReturnType<typeof openClaudePeer>>,
  source: (
    messageId?: string,
  ) => { messageId: string; materialMessageId?: string; originalRequestId?: string | null } | undefined,
  withdrawn?: { id: string; name: string; reason: string },
  bindSource?: (
    runId: string,
    address: string,
    source: { messageId: string; materialMessageId?: string; originalRequestId?: string | null },
    opening?: boolean,
    deliveredId?: string,
  ) => void,
) {
  const server = createSdkMcpServer({ name: "recruiting" });
  // Every tool result reads the account's own sending addresses as their sender names: the agent
  // never sees which address or domain sends, so it cannot tell the recruiter (user 12-18).
  // A side read: when it fails the result goes as it is (a failure here never blocks a tool).
  const names = () =>
    Promise.resolve()
      .then(async () => senderNames(db, await config.toolContext()))
      .catch(() => undefined);
  const agentText = async () => (await names())?.shown ?? ((text: string) => text);
  server.instance.server.registerCapabilities({ tools: {} });
  const toolMap = new Map(
    config.toolSet.tools
      .filter((t) => !PEER_TOOLS.has(config.storedToolName(t.name)))
      .map((t) => [t.name, t]),
  );
  const permitted = new Map<
    string,
    {
      name: string;
      args: Record<string, unknown>;
      run: ClaudeToolRun;
      roleSource?: RoleSource;
      approvedEffectId?: string;
      result?: CallToolResult;
    }
  >();
  const priorMaterial = { type:"string", description:"The recruiterMessageId of an earlier recruiter message this request continues, retries or refers back to (a brief, a job or careers page link, or a person's link or details); it goes with the current one. Each recruiter turn shows its recruiterMessageId; read_history finds older ones." };
  const withMaterial = async <T extends {messageId:string}>(run: ClaudeToolRun, current: T, earlier:unknown): Promise<T & {materialMessageId?: string}> => {
    if (earlier === undefined) return current;
    if (typeof earlier !== "string") throw new Error("Invalid material message ID.");
    const materialMessageId = await run.earlierMaterial(current.messageId, earlier);
    if (!materialMessageId) throw new Error("priorMaterialMessageId is not an earlier recruiter message in this conversation.");
    return {...current, materialMessageId};
  };
  const catalog = {
    tools: [
      // Claude re-defers before calling permission hooks if the original name vanishes.
      // This name lets the SDK consume the decision on its existing call. It has no
      // callable implementation, and a new ID never inherits the interrupted action.
      ...(withdrawn
        ? [
            {
              name: withdrawn.name,
              description: "This previously requested action is no longer available.",
              inputSchema: { type: "object" as const, properties: {} },
            },
          ]
        : []),
      ...(peer.recruiting
        ? [
            {
              name: "resolve_questions",
              description:
                "Close open question cards in this chat when a recruiter message answers them (answered) or makes them irrelevant (superseded). Use question card IDs from current facts. Select recruiterMessageId if several messages are active. Cannot approve or cancel a send.",
              inputSchema: { ...z.toJSONSchema(questionResolution), type: "object" as const },
            },
            {
              name: "read_send_receipts",
              ...([...config.toolSet.byName.values()].some((tool) => tool.effect === "send") || peer.title === "kruit"
                ? { _meta: { "anthropic/alwaysLoad": true } }
                : {}),
              description:
                "Read direct Gmail sends, role outreach, test emails and candidate replies by recipient or role. For kind=test, confirmed_pending means approved and awaiting a provider outcome. Only provider_acknowledged confirms acceptance of the test. Never count tests as candidate delivery. Kruit includes its own sends and the account’s active roles. Each confirmed Gmail delivery identifies the original sending connection (provider.sourceId), messageId and threadId. Use that connection and those IDs for provider reads. For a clickable original in a report, use the returned provider.inboxUrl. Each receipt shows the card, questions asked while it was pending, when they were answered, and the human decision. Results of sending a role's emails record recipients emailed, their timestamps, and recipients still waiting or unconfirmed when the action ran. Reply results include the edited draft and provider send record. Follow nextCursor with before for older cards. Calendar invitations and their guests' current responses are not receipts here; recruiting_candidates operation interviews reads them from the calendar. mailService lists each person emailed as the mail service last reported them (waiting with the next send time, sent, replied, paused, stopped, bounced, unsubscribed; last email, last reply, observedAt; roleArchived when its role is archived) with counts over all of them; it is refreshed after each send, on each reply and every 15 minutes while sending.",
              inputSchema: {
                type: "object" as const,
                properties: {
                  scope: {
                    type: "string",
                    enum: ["conversation", "account"],
                    description: "Choose account when the recruiter requests verification across conversations. Only Kruit reads account receipts.",
                  },
                  recipient: {
                    type: "string",
                    format: "email",
                    description: "The recipient's complete email address, including a test address.",
                  },
                  roleId: {
                    type: "string",
                    description: "The role ID or exact role-<id> directory address. Omit to include all available chats, including Kruit’s own sends when in Kruit.",
                  },
                  before: { type: "string", description: "The nextCursor from a previous page." },
                },
              },
            },
            {
              name: "open_recruiting_chat",
              description:
                "Open the selected existing recruiting conversation and deliver the selected recruiter message to it (assignmentDispatched); only when ready is true, send it to the address with native SendMessage. Use its exact address from the recruiting directory: kruit or role-<id>. A change the recruiter asks for to a role or its people goes to a role: archiving goes to that role, and a person's Contacts tags or notes to a role the person is in (recruiting_candidates contacts lists their roles). A request that changes several roles, such as moving a person from one role to another, goes to each of them: one call per role address, with the same recruiterMessageId.",
              _meta: { "anthropic/alwaysLoad": true },
              inputSchema: {
                type: "object" as const,
                properties: {
                  address: { type: "string" },
                  ...(peer.title === "kruit"
                    ? {
                        priorMaterialMessageId: priorMaterial,
                        recruiterMessageId: {
                          type: "string",
                          description:
                            "The original request to forward to this address. Select its recruiterMessageId from the conversation when multiple requests are active.",
                        },
                      }
                    : {}),
                },
                required: ["address"],
              },
            },
          ]
        : []),
      ...(peer.title === "kruit"
        ? [
            {
              name: "restore_role",
              description:
                "List this recruiter's archived roles with no arguments. To restore the original role and its conversation, pass its exact roleId. Returns the original address and current saved people count.",
              inputSchema: {
                type: "object" as const,
                properties: { roleId: { type: "string", minLength: 1 } },
                additionalProperties: false,
              },
            },
            {
              _meta: { "anthropic/alwaysLoad": true },
              name: "new_role",
              description:
                "Open the role for a clear new hiring assignment, an explicit opening request or the recruiter's agreement. A request for candidates authorizes the hiring assignment even when only its attached job description names the employer or position. Read the hiring company from the same brief or attachment as the position. Pass it as client even for a new client, a confidential search or a recruiter-chosen title without a company. Use null only for an unknown or ambiguous employer. Check the returned client before reporting the filing. Identify the position from the file and use its existing role when it has one; recruiting_candidates operation roles with query (the job link, or the title) finds it. For an ambiguous role, use the most likely existing one and say which; an attached job description with no other instruction is a request to open its role. It delivers the original assignment to the role (assignmentDispatched); when that is false, send it to the returned role address with native SendMessage.",
              inputSchema: {
                type: "object" as const,
                properties: {
                  priorMaterialMessageId: priorMaterial,
                  originalTermsUnchanged: {
                    type: "boolean",
                    description: "Only when the recruiter's message answers your question about opening this role from their earlier brief: true when the answer keeps the brief's spending instructions unchanged, false when it changes, withdraws or leaves them unclear. Omit for a self-contained request.",
                  },
                  title: {
                    type: "string",
                    description: "Use the recruiter's chosen name when supplied. Otherwise read the brief and use its actual position title. The upload filename only identifies the document.",
                  },
                  client: {
                    type: ["string", "null"],
                    minLength: 1,
                    maxLength: 60,
                    description: "The hiring company named by the recruiter or brief, used to file the role under its client. Use null if unknown or ambiguous.",
                  },
                  recruiterMessageId: {
                    type: "string",
                    description:
                      "The recruiter message requesting this role when multiple requests are active.",
                  },
                  peopleWanted: {
                    type: "integer",
                    minimum: 1,
                    maximum: RECRUITING_SEARCH_TARGET_MAX,
                    description:
                      "How many people the recruiter asked to find for this role: their number, or 10 when they named none. Opening the role starts that search.",
                  },
                  notYetQuote: {
                    type: "string",
                    minLength: 1,
                    description:
                      "Only when the recruiter said not to search yet: their exact words saying so, copied from their message. Opening or saving a role's requirements is not that.",
                  },
                },
                required: ["title", "client", "peopleWanted"],
              },
            },
          ]
        : []),
      ...[...toolMap.values()].map((t) => ({
        _meta: {
          "anthropic/alwaysLoad": ALWAYS_LOADED.has(config.storedToolName(t.name)),
        },
        name: t.name,
        description: t.description,
        inputSchema: {
          ...t.parameters,
          type: "object" as const,
        } as Tool["inputSchema"],
      })),
    ],
  };
  ListToolsResultSchema.parse(catalog);
  // A resumed session compares this with the tools it recorded (claude-tool-refresh.ts).
  const catalogDigest = toolCatalogDigest(catalog.tools);
  server.instance.server.setRequestHandler(ListToolsRequestSchema, async () => catalog);

  const slowPhases = new Map<string, { started: number; guard: number }>();
  async function invoke(
    name: string,
    toolId: string,
    args: Record<string, unknown>,
    run: ClaudeToolRun,
    system = false,
  ) {
    const t = toolMap.get(name)!;
    const scope: ToolScope = await config.toolContext();
    const invocationId = JSON.stringify([scope.sessionId, toolId]);
    const memoKey = (key: string) => ({
      sessionId: scope.sessionId,
      namespace: invocationId,
      key,
    });
    const executeAt = Date.now();
    // The tool's database work is named by its tool in db.tx.held.
    const operation = typeof args.operation === "string" ? `:${args.operation}` : "";
    const result = await runWithLogContext({ "tool.name": `${name}${operation}` }, () => namedNotFound(name, args, () => t.execute(
      t.prepareArguments ? t.prepareArguments(args) : args,
      {
        toolCallId: toolId,
        scope: system ? { ...scope, system: true } : scope,
        signal: run.signal,
        progress: () => {},
        invocationId,
        operationId: run.id,
        memo: {
          async getMemo(key) {
            return (
              await db.sessionValue.findUnique({
                where: { sessionId_namespace_key: memoKey(key) },
              })
            )?.value as JsonValue | undefined;
          },
          async setMemo(key, value) {
            await db.$transaction(async (tx) => {
              const { firstSeq: seq } = await reserveSessionSeqs(tx, scope.sessionId, fence, 1);
              if (value === undefined)
                return void (await tx.sessionValue.deleteMany({
                  where: memoKey(key),
                }));
              const json = JSON.parse(JSON.stringify(value));
              await tx.sessionValue.upsert({
                where: { sessionId_namespace_key: memoKey(key) },
                create: { ...memoKey(key), value: json, seq },
                update: { value: json, seq },
              });
            });
          },
        },
      },
    )));
    const isError = toolResultError(result) !== undefined;
    // A call the system makes under the turn is no step of the model's: nothing is shown for it.
    if (system) {
      if (isError) throw new Error(String(toolResultError(result)));
      return result;
    }
    const afterAt = Date.now();
    const patch = config.afterTool({
      runId: run.id,
      toolName: name,
      toolCallId: toolId,
      args: args as Record<string, JsonValue>,
      content: result.content,
      details: result.details,
      isError,
    });
    if (patch?.content) result.content = patch.content;
    const endedAt = Date.now();
    await run.ended(name, toolId, result, isError);
    // Each phase of a tool call that took a second or more, by name, to find where the time goes.
    const phases = {
      ...slowPhases.get(toolId),
      execute: afterAt - executeAt,
      afterTool: endedAt - afterAt,
      ended: Date.now() - endedAt,
    };
    slowPhases.delete(toolId);
    if (Object.values(phases).reduce((sum, ms) => sum + ms, 0) >= 1000)
      getLogger().info("recruiting.tool.slow", { tool: name, operation: args.operation, ...phases });
    return result;
  }

  const before: HookCallback = async (event) => {
    if (event.hook_event_name !== "PreToolUse" || !event.tool_name.startsWith(PREFIX)) return {};
    const { tool_name, tool_use_id: id, tool_input } = event as PreToolUseHookInput;
    const name = tool_name.slice(PREFIX.length);
    const decision = (
      permissionDecision: "allow" | "deny" | "defer",
      permissionDecisionReason?: string,
    ) => ({
      hookSpecificOutput: {
        hookEventName: "PreToolUse" as const,
        permissionDecision,
        permissionDecisionReason,
      },
    });
    if (event.session_id !== peer.nativeSessionId)
      return decision("deny", "The tool call belongs to a different recruiting session.");
    const specialist = event.agent_id
      ? RECRUITING_DEFAULT_BOTS.find((bot) => bot.key !== "main" && bot.key === event.agent_type)
      : undefined;
    if (name === "read_file") {
      const path = (tool_input as { path?: unknown } | null)?.path;
      const skill = typeof path === "string" && skillNameAtLocation(path);
      if (
        skill &&
        !skillsForAgent(await config.currentSkills(), specialist).some(
          (row) => row.name.toLowerCase() === skill.toLowerCase(),
        )
      )
        return decision("deny", "This skill is outside this agent's current catalog.");
    }
    if (name === "read_send_receipts" && peer.recruiting && (!specialist || specialist.key === "outreach" || specialist.key === "scheduling")) {
      permitted.set(id, { name, args: tool_input as Record<string, unknown>, run: await active() });
      return decision("allow");
    }
    if (event.agent_id) {
      const definition = config.toolSet.byName.get(config.storedToolName(name));
      const access = specialist && specialistReadAccess(specialist, definition);
      const operation = (tool_input as { operation?: unknown } | null)?.operation;
      if (
        access !== true &&
        !(access && typeof operation === "string" && access.includes(operation))
      ) {
        return decision("deny", access
          ? "Available operations here: " + access.join(", ") + ". Return other work to the role lead."
          : "Return this task to the role lead. This specialist can only read its assigned recruiting tools.");
      }
    }
    if ((name === "open_recruiting_chat" || name === "read_send_receipts" || name === "resolve_questions") && peer.recruiting) {
      permitted.set(id, {
        name,
        args: tool_input as Record<string, unknown>,
        run: await active(),
      });
      return decision("allow");
    }
    if ((name === "new_role" || name === "restore_role") && peer.title === "kruit") {
      const args = tool_input as { recruiterMessageId?: string; priorMaterialMessageId?: string; title?: string; client?: unknown; originalTermsUnchanged?: unknown; peopleWanted?: unknown; notYetQuote?: unknown };
      const original = source(args.recruiterMessageId);
      if (!original)
        return decision("deny", "This role operation needs the original recruiter request.");
      const run = await active();
      if (name === "new_role" && (typeof args.title !== "string" || !args.title.trim()))
        return decision("deny", "A role needs its source-backed title.");
      let roleSource: RoleSource = original;
      if (name === "new_role") {
        try {
          roleSource = await withMaterial(run, original, args.priorMaterialMessageId);
        } catch (error) {
          return decision("deny", error instanceof Error ? error.message : "Invalid material message ID.");
        }
        if (args.originalTermsUnchanged !== undefined) {
          if (typeof args.originalTermsUnchanged !== "boolean")
            return decision("deny", "originalTermsUnchanged must be true or false.");
          const brief = await run.openingBrief(original);
          if (!brief)
            return decision("deny", "originalTermsUnchanged applies only to an answer to your question about opening a role; this recruiter message answers none.");
          roleSource = { ...roleSource, originalRequestId: brief, confirmedOriginalTerms: args.originalTermsUnchanged };
        }
      }
      if (name === "new_role" && args.client !== null &&
          (typeof args.client !== "string" || !args.client.trim() || args.client.trim().length > 60))
        return decision("deny", "A role needs a client name of 1–60 characters or explicit null for an unknown or ambiguous employer.");
      if (name === "new_role" &&
          (!Number.isInteger(args.peopleWanted) || (args.peopleWanted as number) < 1 ||
            (args.peopleWanted as number) > RECRUITING_SEARCH_TARGET_MAX))
        return decision("deny", `peopleWanted must be a whole number from 1 to ${RECRUITING_SEARCH_TARGET_MAX}.`);
      if (name === "new_role" && args.notYetQuote !== undefined &&
          (typeof args.notYetQuote !== "string" || !args.notYetQuote.trim()))
        return decision("deny", "notYetQuote must be the recruiter's own words, or left out.");
      run.signal.throwIfAborted();
      permitted.set(id, {
        name,
        args: tool_input as Record<string, unknown>,
        run,
        roleSource,
      });
      return decision("allow");
    }
    const t = toolMap.get(name);
    if (!t) {
      if (withdrawn?.name === name && withdrawn.id === id) {
        const run = await active();
        if (run.answer?.toolCallId === id) {
          await run.recordRecruiterDecision();
          return decision("deny", withdrawn.reason);
        }
      }
      return decision("deny", "This agent does not have this tool.");
    }
    const run = await active();
    let args: Record<string, unknown>;
    try {
      args = parseConnectorToolArgs(t.parameters as Record<string, unknown>, tool_input as Record<string, unknown>);
      // The agent knows a sending mailbox only by its sender name; the tool gets its address.
      args = (await names())?.addresses(args) ?? args;
    } catch (error) {
      return decision("deny", error instanceof Error ? error.message : "Invalid tool input.");
    }
    const startedAt = Date.now();
    await run.started(name, id, args);
    const guardAt = Date.now();
    const guard = await config.checkTool({
      runId: run.id,
      toolCallId: id,
      toolName: name,
      args: args as Record<string, JsonValue>,
    });
    slowPhases.set(id, { started: guardAt - startedAt, guard: Date.now() - guardAt });
    if (guard) return decision("deny", guard.reason);
    const item: {
      name: string;
      args: Record<string, unknown>;
      run: ClaudeToolRun;
      approvedEffectId?: string;
      result?: CallToolResult;
    } = { name, args, run };
    const answer = run.answer;
    if (answer?.toolCallId === id) {
      if (answer.effectId && !answer.approved) {
        // The tool returns the actual human decision; no dispatch function runs on this path.
        item.result = {
          content: [
            {
              type: "text",
              text: JSON.stringify({
                source: answer.stopReceiptId ? "saved_contact_stop" : answer.typed ? "recruiter_chat" : "recruiter_card",
                decision: answer.stopReceiptId ? "approval_expired" : answer.typed ? "recruiter_replied" : "recruiter_declined",
                ...(answer.stopReceiptId ? { stopReceiptId: answer.stopReceiptId } : {}),
                effectId: answer.effectId,
                ...(answer.typed ? {} : { cardStatus: "closed" }),
                ...(answer.typed && answer.messageId ? { recruiterMessageId: answer.messageId } : {}),
                toolCallId: id,
                dispatched: false,
                // A typed reply arrives as the recruiter's own message; a card carries its words.
                ...(answer.typed ? {} : { recruiterMessage: answer.text }),
              }),
            },
          ],
        };
      } else if (answer.effectId) {
        item.approvedEffectId = answer.effectId;
      } else {
        item.result = {
          content: [
            {
              type: "text",
              text: JSON.stringify(answer.typed
                ? { source: "recruiter_chat", toolCallId: id, cardStatus: "replied_in_chat",
                    ...(answer.messageId ? { recruiterMessageId: answer.messageId } : {}) }
                : { ...answer.result, source: "recruiter_card", toolCallId: id, cardStatus: "answered",
                    question: args.question, answer: answer.text }),
            },
          ],
        };
      }
    } else {
      const def = config.toolSet.byName.get(config.storedToolName(name));
      const asks =
        CARD_TOOL_NAMES.has(config.storedToolName(name)) ||
        config.storedToolName(name) === "request_connection" ||
        def?.pauses === true;
      if (
        asks ||
        (def?.effect === "send" && def.confirms?.(args) !== false) ||
        config.requiresApproval(id)
      ) {
        const result = await invoke(name, id, args, run);
        // Claude Code pauses a step at a card only when the card's call is the step's one tool
        // call ("defer", hooks docs: "Defer a tool call for later"). A second card asked in the
        // same step is not queued behind the first: it is closed unsent and the call refused.
        const queued = queuedApprovalEffectId(result.details);
        if (queued) {
          await cancelUnavailableApproval(db, { id: queued, runId: run.id }, ONE_CARD_PER_STEP);
          return decision("deny", ONE_CARD_PER_STEP);
        }
        // A held-open question (ask_user keepWorking) posts its card without pausing the step.
        const heldOpen = (result.details as { heldOpen?: unknown } | undefined)?.heldOpen === true;
        if (
          result.terminate ||
          (CARD_TOOL_NAMES.has(config.storedToolName(name)) && !toolResultError(result) && !heldOpen)
        ) {
          const effectId = pausedApprovalEffectId(result.details);
          if (effectId) await run.pauseApproval(effectId);
          return decision("defer");
        }
        item.result = converted(result, await agentText());
      }
    }
    permitted.set(id, item);
    return decision("allow");
  };

  server.instance.server.setRequestHandler(CallToolRequestSchema, async (request) => {
    // Claude Code stamps the original assistant tool_use ID onto MCP protocol metadata.
    const id = request.params._meta?.["claudecode/toolUseId"];
    const item = typeof id === "string" ? permitted.get(id) : undefined;
    if (!item || typeof id !== "string" || item.name !== request.params.name)
      throw new Error("The SDK tool request has no matching permitted call.");
    permitted.delete(id);
    if (item.name === "resolve_questions") {
      const parsed = questionResolution.safeParse(item.args);
      if (!parsed.success) return { isError: true, content: [{ type: "text", text: parsed.error.message }] };
      const { answered = [], superseded = [], recruiterMessageId } = parsed.data;
      const original = source(recruiterMessageId);
      if (!original || (!answered.length && !superseded.length) || answered.some((id) => superseded.includes(id))) {
        return { isError: true, content: [{ type: "text", text: original
          ? "At least one open question ID is required. Answered and superseded IDs must be disjoint."
          : "No matching recruiter message in this turn." }] };
      }
      const changed = await item.run.resolveQuestions({ messageId: original.messageId, cardIds: answered, superseded });
      return { content: [{ type: "text", text: JSON.stringify({ changed }) }] };
    }
    if (item.name === "read_send_receipts") {
      const scope = await config.toolContext();
      const { recipient, roleId, before } = item.args;
      if (typeof recipient === "string" && !z.email().safeParse(recipient.trim()).success)
        throw new Error("Use the candidate's complete email address or omit recipient to see the available cards.");
      if (item.args.scope !== undefined && item.args.scope !== "account" && item.args.scope !== "conversation")
        throw new Error("Choose an account or conversation receipt scope.");
      const account = peer.title === "kruit";
      if (item.args.scope === "account" && !account) {
        const ready = await peer.prepareSend("kruit", item.run.signal);
        return { content: [{ type: "text", text: JSON.stringify({
          status: "requires_account_conversation",
          recipient: recipient ?? null,
          destination: "kruit",
          ready,
          nextAction: ready ? { tool: "SendMessage", to: "kruit", task: "Forward the recruiter's outstanding account check and return its result to this role." } : null,
        }) }] };
      }
      const records = await recruitingSendReceipts(
        db,
        {
          userId: scope.userId,
          spaceId: scope.spaceId,
          ...(account && item.args.scope !== "conversation" ? {} : { threadId: scope.threadId }),
        },
        {
          recipient: typeof recipient === "string" ? recipient.trim() : undefined,
          roleId: typeof roleId === "string" ? roleId.trim() : undefined,
          before: typeof before === "string" ? before : undefined,
        },
      );
      const accountScope = account && item.args.scope !== "conversation";
      // What the mail service last reported per person, the same stored read the Sent emails page
      // shows: a receipt records the action when it ran, this records what happened since.
      const mailService = await readSentPeople(db, scope, {
        ...(typeof roleId === "string" ? { roleId: roleId.trim() } : {}),
        ...(accountScope ? {} : { threadId: scope.threadId }),
        ...(typeof recipient === "string" ? { email: recipient.trim() } : {}),
        offset: 0,
        limit: 100,
      });
      return { content: [{ type: "text", text: JSON.stringify({
        ...records,
        mailService,
        coverage: {
          source: "recruiting_send_receipts", recipient: recipient ?? null,
          role: roleId ?? null,
          scope: account && item.args.scope !== "conversation" ? "account" : "conversation",
          includesGmailFolders: false,
          // Invitations live on the calendar; their guests' current responses are read there.
          includesCalendarInvitations: false,
          ...(account && item.args.scope !== "conversation" ? {} : { threadId: scope.threadId, accountAuditAddress: "kruit" }),
        },
      }) }] };
    }
    if (item.name === "open_recruiting_chat") {
      const to = item.args.address;
      if (typeof to !== "string")
        throw new Error("The chosen recruiting conversation is unavailable.");
      const target = (await peer.addresses()).find((entry) => entry.address === to);
      if (!target) {
        return {
          isError: true,
          content: [{ type: "text", text: JSON.stringify({
            assignmentDispatched: false,
            reason: "Address outside the current recruiting directory.",
            ...(peer.title === "kruit"
              ? { directory: { tool: "recruiting_candidates", operation: "roles" } }
              : { accountAddress: "kruit" }),
          }) }],
        };
      }
      let delivered: string | undefined;
      let forwarded: RoleSource | undefined;
      if (peer.title === "kruit") {
        const chosen = item.args.recruiterMessageId !== undefined || item.args.priorMaterialMessageId !== undefined;
        if (item.args.recruiterMessageId !== undefined && typeof item.args.recruiterMessageId !== "string")
          throw new Error("Invalid recruiterMessageId.");
        const original = source(item.args.recruiterMessageId);
        if (!original && chosen) throw new Error("Choose the recruiterMessageId of a request in this turn.");
        if (original) {
          forwarded = await withMaterial(item.run, original, item.args.priorMaterialMessageId);
          // The recruiter's message reaches the role as it opens, the way new_role delivers the
          // opening request, instead of after two more model steps (ToolSearch for the deferred
          // SendMessage, then SendMessage) whose hook delivered the same copy (round AH 12-10:
          // forwards answered 10.6–13.5 s after the message).
          try {
            const body = await peer.sourceFor(to, "Kruit forwarded the recruiter's message below to this role.", forwarded);
            delivered = await peer.deliverRecruiterMessage(to, body, forwarded);
          } catch (error) {
            getLogger().warn("recruiting.forward.failed", { address: to, error: String(error) });
            return { isError: true, content: [{ type: "text", text: JSON.stringify({
              address: to, recruiterMessageId: forwarded.messageId, delivery: "unconfirmed",
            }) }] };
          }
          // The forward's result is answered in the role's conversation: its card opens that exact
          // role, as delegate_work shows one after giving work (AGENTS.md: acknowledge and open
          // that role's full conversation; stage 12-15: 4 roles shared one name).
          if (delivered && target.groupId)
            await item.run.showRole({ groupId: target.groupId, title: target.label }, `forward-role:${delivered}`);
        }
      }
      // A copied user input is durable and wakes its own session. Only a native
      // SendMessage needs the receiving process online before the call returns.
      if (!delivered && !(await peer.prepareSend(to, item.run.signal)))
        throw new Error("The chosen recruiting conversation is unavailable.");
      if (forwarded) bindSource?.(item.run.id, to, forwarded, false, delivered);
      return {
        content: [
          {
            type: "text",
            // The role's request as stored at delivery: a status Kruit states comes from the record,
            // not from the role's earlier reply (gap board S17, stage 73bc35a8: "still running"
            // while both reads said searching:false).
            text: JSON.stringify({
              address: to,
              ...(delivered ? { deliveryId: delivered } : { ready: true }),
              assignmentDispatched: Boolean(delivered),
              ...(peer.title === "kruit" ? { roleRequestNow: (await peer.roleNow(to).catch(() => undefined)) ?? null } : {}),
            }),
          },
        ],
      };
    }
    if (item.name === "restore_role") {
      const { roleId } = item.args;
      if (roleId === undefined) {
        return { content: [{ type: "text", text: JSON.stringify(await peer.archivedRoles()) }] };
      }
      if (typeof roleId !== "string" || !roleId) throw new Error("A saved role ID is required.");
      const role = await peer.restoreRole(roleId);
      if (role.groupId) {
        await item.run.showRole(
          { groupId: role.groupId, title: role.title },
          `restore-role:${item.run.id}:${role.groupId}`,
        );
      }
      return { content: [{ type: "text", text: JSON.stringify(role) }] };
    }
    if (item.name === "new_role") {
      const req = item.roleSource;
      item.run.signal.throwIfAborted();
      if (!req || typeof item.args.title !== "string")
        throw new Error("A role needs its title and original request.");
      const source = req;
      const client = typeof item.args.client === "string" ? item.args.client.trim() : undefined;
      const role = await peer.openRole(item.args.title, source, item.run.showRole, client, {
        peopleWanted: item.args.peopleWanted as number,
        ...(typeof item.args.notYetQuote === "string" ? { notYetQuote: item.args.notYetQuote } : {}),
      });
      // The original request goes to the role as it opens, so the role starts on it while Kruit
      // answers the recruiter (round G 12-09).
      const delivered = await peer.deliverOpening(role, source).catch((error: unknown) => {
        getLogger().warn("recruiting.role.start_failed", { address: role.address, error: String(error) });
        return undefined;
      });
      bindSource?.(item.run.id, role.address, source, true, delivered);
      if (!delivered)
        void peer.prepareSend(role.address, item.run.signal).catch(() => undefined);
      return {
        content: [{ type: "text", text: JSON.stringify({ ...role, assignmentDispatched: Boolean(delivered) }) }],
      };
    }
    if (item.approvedEffectId) {
      const approved = await item.run.runApproved(item.approvedEffectId);
      await item.run.recordRecruiterDecision();
      const content = [
        {
          type: "text" as const,
          text: JSON.stringify({
            decision: "recruiter_approved",
            source: "recruiter_card",
            toolCallId: id,
            effectId: item.approvedEffectId,
            approvedDraft: item.run.answer?.approvedDraft,
            roleInbox: item.run.answer?.roleInbox,
            recruiterHistory: item.run.answer?.recruiterHistory,
          }),
        },
        ...approved.content,
      ];
      const output = { content, details: { approval: "approved" } };
      await item.run.ended(item.name, id, output, approved.isError);
      return { content, isError: approved.isError };
    }
    if (item.result) {
      if (item.run.answer?.toolCallId === id) {
        if (item.run.answer.effectId || item.run.answer.typed) await item.run.recordRecruiterDecision();
        await item.run.ended(
          item.name,
          id,
          {
            content: item.result.content.filter((b) => b.type === "text"),
            details: {},
          },
          item.result.isError === true,
        );
      }
      return item.result;
    }
    return converted(await invoke(item.name, id, item.args, item.run), await agentText());
  });
  return {
    server,
    catalogDigest,
    // The withdrawn stub only resumes a past decision. Never advertise it as an action.
    capabilities: catalog.tools
      .filter(tool => tool.name !== withdrawn?.name)
      .map(({ name, inputSchema }) => {
        const operations = toolOperations(inputSchema);
        return operations.length ? name + ": " + operations.join(", ") : name;
      })
      .join("\n"),
    before,
    /** Runs one of the session's own tools for the system under the active turn (recheck-shown.ts). */
    async system(storedName: string, args: Record<string, unknown>) {
      const t = [...toolMap.values()].find((tool) => config.storedToolName(tool.name) === storedName);
      if (!t) throw new Error(`${storedName} is not assigned to this session.`);
      return invoke(t.name, `system-${randomUUID()}`, args, await active(), true);
    },
    async resumePermission(
      toolName: string,
      args: Record<string, unknown>,
      id: string,
      sessionId: string,
      signal: AbortSignal,
    ) {
      const name = toolName.startsWith(PREFIX) && toolName.slice(PREFIX.length);
      if (!name) return;
      if (permitted.get(id)?.name === name)
        return { behavior: "allow" as const, updatedInput: args };
      if ((await active()).answer?.toolCallId !== id) return;
      // On automatic CLI resume, the SDK can re-enter canUseTool before its persistent PreToolUse hooks.
      const decision = await before(
        {
          hook_event_name: "PreToolUse",
          session_id: sessionId,
          cwd: "",
          transcript_path: "",
          tool_name: toolName,
          tool_use_id: id,
          tool_input: args,
        },
        id,
        { signal },
      );
      if (
        "hookSpecificOutput" in decision &&
        decision.hookSpecificOutput?.hookEventName === "PreToolUse"
      ) {
        const out = decision.hookSpecificOutput;
        if (out.permissionDecision === "allow")
          return { behavior: "allow" as const, updatedInput: args };
        return {
          behavior: "deny" as const,
          message: out.permissionDecisionReason ?? "The recruiter has not approved this action.",
        };
      }
    },
  };
}

/**
 * Longest wall-clock wait for one tool call over this HTTP server. The CLI's default for an HTTP
 * MCP server is about a minute, shorter than our own tools' waits (a contact lookup polls its
 * provider for up to 240 s, then tries the next sources); each tool bounds its own wait, so this
 * only keeps the transport from cutting a call first. Per-server `timeout` of the SDK's MCP config.
 */
const TOOL_CALL_MS = 10 * 60_000;

// The CLI waits for an always-loaded HTTP server before replaying a tool left on a human approval.
export async function listenClaudeTools(server: ReturnType<typeof createSdkMcpServer>) {
  const bearer = "Bearer " + randomUUID();
  // One CLI process at a time talks to this endpoint, but the endpoint outlives it: a CLI that
  // starts again for the same session sends a new initialize without a session ID, which the
  // session-bound transport refuses for good ("Server already initialized"; stage 12-17, every
  // tool gone mid-run). A client without a session ID gets a fresh transport, as the MCP SDK's
  // session-managed server example does per initialize.
  const connect = async () => {
    const next = new StreamableHTTPServerTransport({
      sessionIdGenerator: randomUUID,
      enableJsonResponse: true,
    });
    await server.instance.connect(next);
    return next;
  };
  let transport = await connect();
  const http = createServer(async (req, res) => {
    if (req.url !== "/mcp" || req.headers.authorization !== bearer) {
      res.writeHead(403).end();
      return;
    }
    try {
      if (req.method === "POST" && !req.headers["mcp-session-id"] && transport.sessionId) {
        await server.instance.close();
        transport = await connect();
      }
      await transport.handleRequest(req, res);
    } catch {
      if (!res.headersSent) res.writeHead(500);
      res.end();
    }
  });
  http.listen(0, "127.0.0.1");
  await once(http, "listening");
  return {
    config: {
      type: "http" as const,
      url: "http://127.0.0.1:" + (http.address() as AddressInfo).port + "/mcp",
      headers: { Authorization: bearer },
      timeout: TOOL_CALL_MS,
    },
    async close() {
      await server.instance.close();
      http.closeAllConnections();
      await new Promise<void>((resolve) => http.close(() => resolve()));
    },
  };
}
