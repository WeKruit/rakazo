import type { JsonValue } from "@rakazo/contracts";
import { createBrowserProvider } from "@rakazo/adapters/modules/browser-provider-factory";
import { resolveBotWorkspaceCwd } from "@rakazo/adapters/modules/computer-support";
import type { ExecutorDeps } from "@rakazo/adapters/modules/executor";
import { ROUTINE_PROBE_TIMEOUT_MS, runRoutineProbe } from "@rakazo/adapters/modules/routine-probe";
import { storeToolOutputArtifact } from "@rakazo/adapters/modules/thread-artifacts";
import { createWebProvider } from "@rakazo/adapters/modules/web/web-provider-factory";
import { withWorkNote } from "@rakazo/adapters/modules/work-estimate";
import { redactSecrets } from "@rakazo/core";
import type { SessionLoadDeps, SessionRunnerTools } from "../../src/runtime/session-load.js";
import { adapterContextFor } from "../../src/tools/adapter-context.js";
import { builtinCatalogs, builtinDefinitions } from "../../src/tools/builtin/catalog.js";
import type { BuiltinServices } from "../../src/tools/builtin/services.js";
import type { ConnectorCatalogDeps } from "../../src/tools/connector/catalog.js";
import { connectorCatalog, createConnectorSend } from "../../src/tools/connector/catalog.js";
import { emailFactFindings } from "../../src/tools/connector/email-fact-review.js";
import { createReplySteps } from "../../src/tools/connector-reply.js";
import { connectorReadArgs, connectorReadDone } from "../../src/tools/connector-steps.js";
import { recruitingCatalog } from "../../src/tools/recruiting/catalog.js";
import { peopleSearchReturned, searchRequestSteps } from "../../src/tools/recruiting/research.js";
import { showGmailOriginal } from "../../src/tools/recruiting/show-original.js";
import { showSavedRoleEmails } from "../../src/tools/recruiting/show-role-emails.js";
import { boundToolResult } from "../../src/tools/results.js";
import { createSendConfirmation } from "./confirmation.js";
import type { ToolCall } from "./contract.js";
import { createEffectLedger } from "@rakazo/domain/approvals";
import { createRunOperations } from "./operation.js";

// The runner's tools for one worker (plan step 5, workstream D): every family's catalog built
// once from the worker's own dependencies (the same ones the executor was given), the effect
// ledger and send confirmation of the contract, and each operation's facts. The composition root
// passes the result to `bindSessionRunner`; nothing here holds a session's state but the
// operation facts, which end with their operation.

/** A model's context window when its configuration names none (Pi's default for an unknown one). */
const DEFAULT_CONTEXT_WINDOW = 128_000;

export function createSessionRunner(
  deps: ExecutorDeps,
  readAccountSpend: NonNullable<SessionLoadDeps["readAccountSpend"]>,
): SessionRunnerTools {
  const effects = createEffectLedger(deps.prisma);
  const confirmation = createSendConfirmation({
    prisma: deps.prisma,
    effects,
    secrets: deps.secrets,
  });
  const adapterContext = adapterContextFor(deps);
  const operations = createRunOperations(deps);
  const connectorDeps = (
    connector: NonNullable<ExecutorDeps["connector"]>,
  ): ConnectorCatalogDeps => ({
    prisma: deps.prisma,
    connector,
    artifacts: deps.artifacts,
    jobs: deps.jobs,
    events: deps.events,
    effects,
    context: adapterContext,
    secrets: deps.secrets,
  });
  const recruitingDeps = {
    readAccountSpend,
    prisma: deps.prisma,
    events: deps.events,
    jobs: deps.jobs,
    ...(deps.artifacts ? { artifacts: deps.artifacts } : {}),
    ...(deps.connector ? { connector: deps.connector } : {}),
    ...(deps.webOrigin ? { webOrigin: deps.webOrigin } : {}),
    adapterContext: (call: Parameters<ReturnType<typeof adapterContextFor>>[1] & object) =>
      adapterContext(call.scope, call),
  };
  const builtin: BuiltinServices = {
    deps,
    web: deps.web ?? createWebProvider(),
    browser: deps.browser ?? createBrowserProvider(undefined, { sandbox: deps.sandbox }),
    cloudAgent: deps.cloudAgent ?? null,
    operation: (call) => operations.get(call),
  };
  // Which builtin names an agent has is decided by the session's assignment (`loadAssignedTools`);
  // the builtin catalogs offer every definition they have.
  const builtinNames = builtinDefinitions(builtin).map((definition) => definition.name);
  const steps = {
    prisma: deps.prisma,
    jobs: deps.jobs,
    ...(deps.artifacts ? { artifacts: deps.artifacts } : {}),
  };
  const readDone = connectorReadDone(steps);
  const searchSaved = peopleSearchReturned(recruitingDeps);
  // What a dispatch's bookkeeping could not save, by call; the dispatch's result carries it.
  const bookkeeping = new Map<string, string[]>();
  const searchRequest = searchRequestSteps(recruitingDeps, bookkeeping);
  const connector: ConnectorCatalogDeps | undefined = deps.connector
    ? {
        ...connectorDeps(deps.connector),
        replies: createReplySteps({
          prisma: deps.prisma,
          connector: deps.connector,
          ...(deps.artifacts ? { artifacts: deps.artifacts } : {}),
          ...(deps.fileLinks ? { fileLinks: deps.fileLinks } : {}),
          context: adapterContext,
        }),
        beforeRead: async (call, tool, args) =>
          connectorReadArgs(steps)(call, tool, await searchRequest(call, tool, args)),
        async afterRead(call, read) {
          const notSaved = bookkeeping.get(call.invocationId);
          bookkeeping.delete(call.invocationId);
          const result = await afterConnectorRead(call, read);
          return (notSaved ? withNotSaved(result, notSaved) : result) as JsonValue;
        },
        async afterInternal(call, write) {
          if (write.tool.route?.toolName !== "native_instantly_ensure_role_campaign")
            return write.result;
          const shown = await showSavedRoleEmails(recruitingDeps, call, write.args, write.result);
          // What the saved emails say that no record states, as a fact for the role (never a stop).
          const steps = Array.isArray(write.args.steps)
            ? (write.args.steps as Record<string, unknown>[])
            : [];
          const facts = steps.length
            ? await emailFactFindings(deps, call, steps).catch(() => undefined)
            : undefined;
          return (shown || facts) &&
            write.result &&
            typeof write.result === "object" &&
            !Array.isArray(write.result)
            ? ({ ...write.result, ...(shown ? { shownInChat: shown } : {}), ...facts } as JsonValue)
            : write.result;
        },
      }
    : undefined;
  async function afterConnectorRead(
    call: ToolCall,
    read: Parameters<NonNullable<ConnectorCatalogDeps["afterRead"]>>[1],
  ) {
    const saved = await searchSaved(call, read.tool, read.endpoint, read.effectId, read.result);
    const done = await readDone(call, read.tool, read.effectId, read.result, saved ?? read.result);
    if (read.showMessageId) {
      const shown = await showGmailOriginal(recruitingDeps, call, read.showMessageId, read.result);
      if (shown) return { original: done as JsonValue, shownToRecruiter: shown };
    }
    // A lookup's countdown, else the note its start gave (the executor's order).
    return (
      read.note && done === (saved ?? read.result) ? withWorkNote(done, read.note) : done
    ) as JsonValue;
  }
  return {
    catalogs: [
      ...builtinCatalogs(builtin, async () => builtinNames),
      recruitingCatalog(
        recruitingDeps,
        connector ? { send: createConnectorSend(connector), connector } : {},
      ),
      ...(connector ? [connectorCatalog(connector)] : []),
    ],
    services: { effects, confirmation },
    bound: boundToolResult({
      ...(deps.artifacts
        ? {
            async store(output, call) {
              const facts = await operations.get(call);
              return storeToolOutputArtifact(
                { prisma: deps.prisma, artifacts: deps.artifacts! },
                {
                  spaceId: call.scope.spaceId,
                  userId: call.scope.userId,
                  botId: call.scope.botId,
                  ...(facts.thread.groupId ? { groupId: facts.thread.groupId } : {}),
                  runId: call.operationId,
                  toolName: output.name,
                  executionId: output.invocationId,
                  text: redactSecrets(output.text, facts.secrets.values),
                },
              );
            },
          }
        : {}),
      contextWindow: (call) =>
        operations.contextWindow(call.scope.sessionId) ?? DEFAULT_CONTEXT_WINDOW,
    }),
    operations,
    // A routine's check command on the run's own computer, before its prompt starts the run
    // (session-host `RoutineCheck`): the operation's lease, network and workspace, as a tool's.
    async probe(scope, operationId, command) {
      const call = { scope, operationId } as ToolCall;
      const facts = await operations.get(call);
      return runRoutineProbe(
        async () =>
          deps.sandbox.execute(
            await facts.computer.get(),
            {
              argv: ["bash", "-lc", command],
              cwd: resolveBotWorkspaceCwd(facts.computer.mode, facts.bot.id, undefined),
              timeoutMs: ROUTINE_PROBE_TIMEOUT_MS,
            },
            facts.context,
          ),
        facts.secrets.values,
      );
    },
  };
}

/** A result with the bookkeeping its call could not save, stated beside what the call returned. */
function withNotSaved(result: unknown, notSaved: string[]): unknown {
  return result !== null && typeof result === "object" && !Array.isArray(result)
    ? { ...(result as Record<string, unknown>), notSaved }
    : { result, notSaved };
}
