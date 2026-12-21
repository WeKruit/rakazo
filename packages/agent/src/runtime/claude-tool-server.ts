import { newRole, priorMaterialMessageIds } from "../../tools/new_role/index.js";
import { toToolResult } from "../../tools/_kit/factory.js";
import { sanitizeConnectorError } from "@rakazo/adapters/modules/connector-safety";
import type { RoleSource } from "@rakazo/adapters/modules/recruiting/roles/role-start";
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
import { toolOperations, type JsonValue, type ToolResult } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import { readSentPeople } from "@rakazo/domain/outreach"
import { recruitingSendReceipts } from "@rakazo/domain/mail"
import { reserveSessionSeqs, type QuestionResolution } from "@rakazo/domain/conversations";
import { formatAgentSkillsListing, skillAtLocation, skillNameAtLocation, skillsForAgent } from "@rakazo/adapters/modules/agent-skills";
import { pausedApprovalEffectId } from "@rakazo/adapters/modules/approval-effect";
import { parseConnectorToolArgs } from "@rakazo/adapters/modules/lazy-tool-catalog";
import { RoleMaterialConflict, type openClaudePeer } from "./claude-peers.js";
import type { ApprovedCallOutcome } from "./session-host.js";
import type { NativeRecruitingConfig } from "./session-load.js";
import { senderNames } from "../tools/card-sender-names.js";
import { connectorFailureDetails } from "../tools/connector/catalog.js";
import { CARD_TOOL_NAMES } from "./session-tools.js";
import { toolResultError } from "./tool-result-error.js";
import { toolCatalogDigest } from "./claude-tool-refresh.js";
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
const readsSendReceipts = (key: string) => key === "outreach" || key === "scheduling";

/** The SDK preloads AgentDefinition.skills bodies. Specialists instead discover the
 * assigned catalog and read the selected SKILL.md with the existing product read_file. */
export function claudeRecruitingSpecialists(
  config: NativeRecruitingConfig,
): Record<string, AgentDefinition> {
  return Object.fromEntries(
    RECRUITING_DEFAULT_BOTS.filter((bot) => bot.key !== "main").map((bot) => {
      const skills = skillsForAgent(config.skills, bot);
      const catalog = formatAgentSkillsListing(skills);
      const available = config.toolSet.tools.flatMap(({ name }) => {
        const access = specialistReadAccess(bot, config.toolSet.byName.get(config.storedToolName(name)));
        return access ? [{ name, access }] : [];
      });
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
          tools: [...available.map(({ name }) => PREFIX + name), ...(readsSendReceipts(bot.key) ? [`${PREFIX}read_send_receipts`] : [])],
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
  typed?: boolean | "before_card";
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

const receiptQuery = z.strictObject({
  scope: z.enum(["conversation", "account"]).describe("Choose account when the recruiter requests verification across conversations. Only Kruit reads account receipts.").optional(),
  recipient: z.string().trim().pipe(z.email({ error: "Use the candidate's complete email address or omit recipient to see the available cards." })).describe("The recipient's complete email address, including a test address.").optional(),
  roleId: z.string().trim().describe("The role ID or exact role-<id> directory address. Omit to include all available chats, including Kruit’s own sends when in Kruit.").optional(),
  before: z.string().describe("The nextCursor from a previous page.").optional(),
});
const chatRequest = z.strictObject({
  address: z.string(),
  priorMaterialMessageIds,
  recruiterMessageId: z.string().describe("The original request to forward to this address. Select its recruiterMessageId from the conversation when multiple requests are active.").optional(),
});
const restoreRole = z.strictObject({
  roleId: z.string().min(1).optional(),
  recruiterMessageId: z.string().min(1).describe("Select the request when multiple recruiter messages are active.").optional(),
});
const questionResolution = z.strictObject({
  recruiterMessageId: z.string().min(1).optional(),
  answered: z.array(z.string().min(1)).optional(),
  superseded: z.array(z.string().min(1)).optional(),
});

export interface ClaudeToolRun {
  id: string;
  promptMessageId?: string;
  signal: AbortSignal;
  /** The request behind the question this recruiter message answers, if it answers one. */
  openingBrief(source: { messageId: string; originalRequestId?: string | null }): Promise<string | undefined>;
  showRole(
    role: { groupId: string; title: string; openingRequestMessageId?: string },
    clientNonce?: string,
  ): Promise<unknown>;
  answer?: ClaudeCardAnswer;
  /** All selected recruiter messages in conversation order, or none if any is invalid. */
  earlierMaterial(currentId: string, earlierIds: string[]): Promise<string[] | undefined>;
  runApproved(effectId: string): Promise<ApprovedCallOutcome>;
  recordRecruiterDecision(): Promise<void>;
  resolveQuestions(input: QuestionResolution): Promise<boolean>;
  pauseApproval(effectId: string): Promise<void>;
  started(name: string, id: string, args: Record<string, unknown>): Promise<void>;
  ended(name: string, id: string, output: ToolResult<unknown>, error: boolean, args?: Record<string, unknown>): Promise<void>;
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
  config: NativeRecruitingConfig,
  db: PrismaClient,
  fence: number,
  active: (promptId?: string) => Promise<ClaudeToolRun>,
  peer: Awaited<ReturnType<typeof openClaudePeer>>,
  sources: () => Promise<(messageId?: string) => RoleSource | undefined>,
  withdrawn?: { id: string; name: string; reason: string },
  bindSource?: (
    runId: string,
    address: string,
    source: RoleSource,
    opening?: boolean,
    deliveredId?: string,
  ) => void,
  secrets: string[] = [],
) {
  const server = createSdkMcpServer({ name: "recruiting" });
  // Every tool result reads the account's own sending addresses as their sender names: the agent
  // never sees which address or domain sends, so it cannot tell the recruiter (user 12-18).
  // A side read: when it fails the result goes as it is (a failure here never blocks a tool).
  const names = () =>
    Promise.resolve()
      .then(async () => senderNames(db, await config.toolContext()))
      .catch(() => undefined);
  const agentText = async (name?: string) => {
    const account = await names();
    const senderTool = name && config.storedToolName(name).endsWith("ensure_sender");
    return (text: string): string => {
      const shown = account?.shown(text) ?? text;
      if (!senderTool && shown === text) return text;
      let value;
      try { value = JSON.parse(text); } catch { return shown; }
      const route = senderTool && value?.structuredContent?.result;
      // Keep the exact proposal for its approval. Active and pending identities are shown by name.
      if (route && route.state !== "needs_confirmation") {
        const current = Array.isArray(route.senders) ? route.senders : [];
        const pending = Array.isArray(route.pending) ? route.pending : [];
        if (typeof route.defaultMailbox === "string") {
          route.defaultSenderName = account?.nameOf(route.defaultMailbox) ??
            current.find((s: { email?: string }) => s?.email === route.defaultMailbox)?.displayName;
          delete route.defaultMailbox;
        }
        for (const sender of [route, ...current, ...pending]) {
          if (typeof sender?.email !== "string") continue;
          sender.displayName = account?.nameOf(sender.email) ?? sender.displayName;
          delete sender.email;
        }
        text = JSON.stringify(value);
      }
      // Preserve indexed addresses' redaction and the original precision of unrelated receipts.
      return account?.shown(text, true) ?? text;
    };
  };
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
      invoke?: () => Promise<unknown>;
      approvedEffectId?: string;
      result?: CallToolResult;
    }
  >();
  const withMaterial = async <T extends { messageId: string }>(run: ClaudeToolRun, current: T, earlier?: string[]) => {
    if (!earlier) return current;
    const materialMessageIds = await run.earlierMaterial(current.messageId, earlier);
    if (!materialMessageIds) throw new Error("A selected source is not an earlier recruiter message in this conversation.");
    return { ...current, materialMessageIds };
  };
  const openChat = peer.title === "kruit" ? chatRequest : chatRequest.pick({ address: true });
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
                "Close open questions in this chat by cardId from ask_user or current facts. A recruiter message can answer (answered) or replace (superseded) a question. Select recruiterMessageId when several are active. A later report from the same role can only supersede questions posted on its earlier report. Cannot approve or cancel a send.",
              inputSchema: { ...z.toJSONSchema(questionResolution), type: "object" as const },
            },
            {
              name: "read_send_receipts",
              ...([...config.toolSet.byName.values()].some((tool) => tool.effect === "send") || peer.title === "kruit"
                ? { _meta: { "anthropic/alwaysLoad": true } }
                : {}),
              description:
                "Read direct Gmail sends, role outreach, test emails and candidate replies by recipient or role. For kind=test, the chat card shows only the draft and decision. Check readiness on the mailbox. confirmed_pending awaits an outcome. provider_acknowledged means all steps were accepted. Partial results split provider.sent, unknown and notSent. Acceptance proves neither arrival nor candidate contact. Kruit includes its own sends and the account’s active roles. Each confirmed Gmail delivery identifies the original sending connection (provider.sourceId), messageId and threadId. Use that connection and those IDs for provider reads. For a clickable original in a report, use the returned provider.inboxUrl. Receipts include approval history and any questions with answer times. Results of sending a role's emails record recipients emailed, their timestamps, and recipients still waiting or unconfirmed when the action ran. Reply results include the edited draft and provider send record. Follow nextCursor with before for older cards. Calendar invitations and their guests' current responses are not receipts here; recruiting_candidates operation interviews reads them from the calendar. mailService lists each person emailed as the mail service last reported them (waiting with the next send time, sent, replied, paused, stopped, bounced, unsubscribed; last email, last reply, observedAt; roleArchived when its role is archived) with counts over all of them; it is refreshed after each send, on each reply and every 15 minutes while sending.",
              inputSchema: { ...z.toJSONSchema(receiptQuery), type: "object" as const },
            },
            {
              name: "open_recruiting_chat",
              description:
                "Open the selected existing recruiting conversation and deliver the selected recruiter message to it (assignmentDispatched); only when ready is true, send it to the address with native SendMessage. Use its exact address from the recruiting directory: kruit or role-<id>. A change the recruiter asks for to a role or its people goes to a role: archiving goes to that role, and a person's Contacts tags or notes to a role the person is in (recruiting_candidates contacts lists their roles). A request that changes several roles, such as moving a person from one role to another, goes to each of them: one call per role address, with the same recruiterMessageId.",
              _meta: { "anthropic/alwaysLoad": true },
              inputSchema: { ...z.toJSONSchema(openChat), type: "object" as const },
            },
          ]
        : []),
      ...(peer.title === "kruit"
        ? [
            {
              name: "restore_role",
              description:
                "List this recruiter's archived roles with no arguments. To restore the original role and its conversation, pass its exact roleId. Returns the original address and current saved people count.",
              inputSchema: { ...z.toJSONSchema(restoreRole), type: "object" as const },
            },
            {
              _meta: { "anthropic/alwaysLoad": true },
              ...newRole.definition,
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
  ) {
    const t = toolMap.get(name)!;
    const scope: ToolScope = await config.toolContext();
    run.signal.throwIfAborted();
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
        scope,
        signal: run.signal,
        progress: () => {},
        invocationId,
        operationId: run.id,
        ...(run.promptMessageId ? { promptMessageId: run.promptMessageId } : {}),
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
    ))).catch((error: unknown) => {
      // An admitted tool can fail without invalidating the SDK request or ending the conversation.
      if (run.signal.aborted || (error instanceof Error && error.name === "AbortError")) throw error;
      return toToolResult(
        connectorFailureDetails(error, secrets) ?? { error: sanitizeConnectorError(error, secrets) },
      );
    });
    const isError = toolResultError(result) !== undefined;
    const afterAt = Date.now();
    config.afterTool({
      runId: run.id,
      toolName: name,
      toolCallId: toolId,
      args: args as Record<string, JsonValue>,
      content: result.content,
      details: result.details,
      isError,
    });
    const endedAt = Date.now();
    await run.ended(name, toolId, result, isError, args);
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
          (row) => skillAtLocation(row, skill),
        )
      )
        return decision("deny", "This skill is outside this agent's current catalog.");
    }
    if (event.agent_id) {
      const definition = config.toolSet.byName.get(config.storedToolName(name));
      const access = specialist && (name === "read_send_receipts"
        ? readsSendReceipts(specialist.key)
        : specialistReadAccess(specialist, definition));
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
    if (name === newRole.definition.name && peer.title === "kruit") {
      const prepared = await newRole.prepare(tool_input, await sources(), active, withMaterial);
      if (typeof prepared === "string") return decision("deny", prepared);
      const { args, run } = prepared;
      permitted.set(id, {
        name, args, run,
        invoke: () => prepared.invoke(async (title, request, client, search) => {
          const role = await peer.openRole(title, request, run.showRole, client, search);
          if (!prepared.needsAssignment(role)) return role;
          const assignment = { ...request, materialRef: role.materialRef };
          let delivery;
          try {
            delivery = await peer.deliverOpening(role, assignment, run.signal);
          } catch (error) {
            if (error instanceof RoleMaterialConflict)
              return { ...role, assignmentDispatched: false, reason: error.message };
            getLogger().warn("recruiting.role.start_failed", { address: role.address, error: String(error) });
          }
          bindSource?.(run.id, role.address, assignment, true, delivery?.inputId);
          if (!delivery) void peer.prepareSend(role.address, run.signal).catch(() => undefined);
          return { ...role, assignmentDispatched: Boolean(delivery), ...(delivery?.submitted === false && { alreadyDelivered: true }) };
        }),
      });
      return decision("allow");
    }
    if (name === "restore_role" && peer.title === "kruit") {
      const parsed = restoreRole.safeParse(tool_input);
      if (!parsed.success) return decision("deny", z.prettifyError(parsed.error));
      const args = parsed.data;
      if (!(await sources())(args.recruiterMessageId))
        return decision("deny", "This role operation needs the original recruiter request.");
      const run = await active();
      run.signal.throwIfAborted();
      permitted.set(id, { name, args, run });
      return decision("allow");
    }
    const refuse = (run: ClaudeToolRun, reason: string) => {
      if (event.agent_id || run.answer?.toolCallId !== id || !run.answer.typed)
        return decision("deny", reason);
      // A denial has no post-tool hook for the typed reply. Let the SDK consume
      // only the refusal on this exact replay, never the original action.
      permitted.set(id, { name, args: {}, run, result: {
        isError: true, content: [{ type: "text", text: reason }],
      } });
      return decision("allow");
    };
    const t = toolMap.get(name);
    if (!t) {
      if (withdrawn?.name === name && withdrawn.id === id) {
        const run = await active();
        if (run.answer?.toolCallId === id) {
          if (!run.answer.typed) await run.recordRecruiterDecision();
          return refuse(run, withdrawn.reason);
        }
      }
      return decision("deny", "This agent does not have this tool.");
    }
    const run = await active(event.agent_id ? undefined : event.prompt_id);
    let args: Record<string, unknown>;
    try {
      args = parseConnectorToolArgs(t.parameters as Record<string, unknown>, tool_input as Record<string, unknown>);
      // The agent knows a sending mailbox only by its sender name; the tool gets its address.
      args = (await names())?.addresses(args) ?? args;
    } catch (error) {
      return refuse(run, error instanceof Error ? error.message : "Invalid tool input.");
    }
    const guardAt = Date.now();
    const guard = await config.checkTool({
      runId: run.id,
      toolCallId: id,
      toolName: name,
      args: args as Record<string, JsonValue>,
    });
    if (guard) return refuse(run, guard.reason);
    const startedAt = Date.now();
    await run.started(name, id, args);
    slowPhases.set(id, { guard: startedAt - guardAt, started: Date.now() - startedAt });
    const item: {
      name: string;
      args: Record<string, unknown>;
      run: ClaudeToolRun;
      approvedEffectId?: string;
      result?: CallToolResult;
    } = { name, args, run };
    const answer = run.answer;
    if (answer?.toolCallId === id) {
      if (answer.typed === "before_card") {
        item.result = {
          content: [{ type: "text", text: JSON.stringify({ toolCallId: id, cardStatus: "unanswered" }) }],
        };
      } else if (answer.effectId && !answer.approved) {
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
        // Only the visible card pauses the SDK. A queued send already has its own unsent receipt.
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
        item.result = converted(result, await agentText(name));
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
    // Refused replays never started. A stop also preserves already committed receipts.
    if (item.result && (item.result.isError || item.run.signal.aborted)) return item.result;
    item.run.signal.throwIfAborted();
    if (item.name === "resolve_questions") {
      const parsed = questionResolution.safeParse(item.args);
      if (!parsed.success) return { isError: true, content: [{ type: "text", text: parsed.error.message }] };
      const { answered = [], superseded = [], recruiterMessageId } = parsed.data;
      const original = (await sources())(recruiterMessageId);
      const report = peer.title === "kruit" && !recruiterMessageId && !answered.length;
      if ((!original && !report) || (!answered.length && !superseded.length) || answered.some((id) => superseded.includes(id))) {
        return { isError: true, content: [{ type: "text", text: original
          ? "At least one open question ID is required. Answered and superseded IDs must be disjoint."
          : "No matching recruiter message in this turn." }] };
      }
      const changed = await item.run.resolveQuestions(original
        ? { messageId: original.messageId, cardIds: answered, superseded }
        : { peerRunId: item.run.id, cardIds: [], superseded });
      return { content: [{ type: "text", text: JSON.stringify({ changed }) }] };
    }
    if (item.name === "read_send_receipts") {
      const { recipient, roleId, before, scope: requestedScope } = receiptQuery.parse(item.args);
      const scope = await config.toolContext();
      const account = peer.title === "kruit";
      if (requestedScope === "account" && !account) {
        const ready = await peer.prepareSend("kruit", item.run.signal);
        return { content: [{ type: "text", text: JSON.stringify({
          status: "requires_account_conversation",
          recipient: recipient ?? null,
          destination: "kruit",
          ready,
          nextAction: ready ? { tool: "SendMessage", to: "kruit", task: "Forward the recruiter's outstanding account check and return its result to this role." } : null,
        }) }] };
      }
      const accountScope = account && requestedScope !== "conversation";
      const records = await recruitingSendReceipts(
        db,
        {
          userId: scope.userId,
          spaceId: scope.spaceId,
          ...(accountScope ? {} : { threadId: scope.threadId }),
        },
        { recipient, roleId, before },
      );
      // What the mail service last reported per person, the same stored read the Sent emails page
      // shows: a receipt records the action when it ran, this records what happened since.
      const mailService = await readSentPeople(db, scope, {
        ...(roleId !== undefined ? { roleId } : {}),
        ...(accountScope ? {} : { threadId: scope.threadId }),
        ...(recipient !== undefined ? { email: recipient } : {}),
        offset: 0,
        limit: 100,
      });
      const shown = await agentText();
      return { content: [{ type: "text", text: shown(JSON.stringify({
        ...records,
        mailService,
        coverage: {
          source: "recruiting_send_receipts", recipient: recipient ?? null,
          role: roleId ?? null,
          scope: accountScope ? "account" : "conversation",
          includesGmailFolders: false,
          // Invitations live on the calendar; their guests' current responses are read there.
          includesCalendarInvitations: false,
          ...(accountScope ? {} : { threadId: scope.threadId, accountAuditAddress: "kruit" }),
        },
      })) }] };
    }
    if (item.name === "open_recruiting_chat") {
      const { address: to, recruiterMessageId, priorMaterialMessageIds }: z.infer<typeof chatRequest> = openChat.parse(item.args);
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
      let delivery;
      let forwarded: RoleSource | undefined;
      if (peer.title === "kruit") {
        const chosen = recruiterMessageId !== undefined || priorMaterialMessageIds !== undefined;
        const original = (await sources())(recruiterMessageId);
        if (!original && chosen) throw new Error("Choose the recruiterMessageId of a request in this turn.");
        if (original) {
          forwarded = await withMaterial(item.run, original, priorMaterialMessageIds);
          // The recruiter's message reaches the role as it opens, the way new_role delivers the
          // opening request, instead of after two more model steps (ToolSearch for the deferred
          // SendMessage, then SendMessage) whose hook delivered the same copy (round AH 12-10:
          // forwards answered 10.6–13.5 s after the message).
          try {
            const body = await peer.sourceFor(to, "Kruit forwarded the recruiter's message below to this role.", forwarded);
            delivery = await peer.deliverRecruiterMessage(to, body, forwarded, item.run.signal);
          } catch (error) {
            getLogger().warn("recruiting.forward.failed", { address: to, error: String(error) });
            return { isError: true, content: [{ type: "text", text: JSON.stringify({
              address: to, recruiterMessageId: forwarded.messageId,
              ...(error instanceof RoleMaterialConflict
                ? { assignmentDispatched: false, reason: error.message }
                : { delivery: "unconfirmed" }),
            }) }] };
          }
          // The forward's result is answered in the role's conversation: its card opens that exact
          // role, as delegate_work shows one after giving work (AGENTS.md: acknowledge and open
          // that role's full conversation; stage 12-15: 4 roles shared one name).
          if (delivery?.submitted && target.groupId)
            await item.run.showRole({ groupId: target.groupId, title: target.label }, `forward-role:${delivery.inputId}`);
        }
      }
      // A copied user input is durable and wakes its own session. Only a native
      // SendMessage needs the receiving process online before the call returns.
      if (!delivery && !(await peer.prepareSend(to, item.run.signal)))
        throw new Error("The chosen recruiting conversation is unavailable.");
      if (forwarded) bindSource?.(item.run.id, to, forwarded, false, delivery?.inputId);
      return {
        content: [
          {
            type: "text",
            // The role's request as stored at delivery: a status Kruit states comes from the record,
            // not from the role's earlier reply (gap board S17, stage 73bc35a8: "still running"
            // while both reads said searching:false).
            text: JSON.stringify({
              address: to,
              ...(delivery ? { deliveryId: delivery.inputId } : { ready: true }),
              assignmentDispatched: Boolean(delivery),
              ...(delivery?.submitted === false && { alreadyDelivered: true }),
              ...(peer.title === "kruit" ? { roleRequestNow: (await peer.roleNow(to).catch(() => undefined)) ?? null } : {}),
            }),
          },
        ],
      };
    }
    if (item.name === "restore_role") {
      const { roleId } = item.args as z.infer<typeof restoreRole>;
      if (roleId === undefined) {
        return { content: [{ type: "text", text: JSON.stringify(await peer.archivedRoles()) }] };
      }
      const role = await peer.restoreRole(roleId, item.run);
      if (role.groupId) {
        await item.run.showRole(
          { groupId: role.groupId, title: role.title },
          `restore-role:${item.run.id}:${role.groupId}`,
        );
      }
      return { content: [{ type: "text", text: JSON.stringify(role) }] };
    }
    if (item.invoke) {
      const result = await item.invoke();
      return { content: [{ type: "text", text: JSON.stringify(result) }] };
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
      const shown = await agentText(item.name);
      return {
        content: content.map((block, index) => index && block.type === "text" ? { ...block, text: shown(block.text) } : block),
        isError: approved.isError,
      };
    }
    if (item.result) {
      if (item.run.answer?.toolCallId === id) {
        if (item.run.answer.effectId && !item.run.answer.typed) await item.run.recordRecruiterDecision();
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
    return converted(await invoke(item.name, id, item.args, item.run),
      await agentText(item.name));
  });
  return {
    server,
    catalogDigest,
    // The SDK already supplies always-loaded definitions. Only deferred tools need discovery hints.
    capabilities: catalog.tools
      .filter(tool => tool.name !== withdrawn?.name && tool._meta?.["anthropic/alwaysLoad"] !== true)
      .map(({ name, inputSchema }) => {
        const operations = toolOperations(inputSchema);
        return operations.length ? name + ": " + operations.join(", ") : name;
      })
      .join("\n"),
    before,
    async resumePermission(
      toolName: string,
      args: Record<string, unknown>,
      id: string,
      sessionId: string,
      signal: AbortSignal,
    ) {
      const name = toolName.startsWith(PREFIX) && toolName.slice(PREFIX.length);
      if (!name) return;
      const item = permitted.get(id);
      if (item?.name === name && (item.result || !item.run.signal.aborted))
        return { behavior: "allow" as const, updatedInput: args };
      const run = await active();
      if (run.signal.aborted || run.answer?.toolCallId !== id) return;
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
