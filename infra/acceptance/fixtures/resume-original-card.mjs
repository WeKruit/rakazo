// A fresh process with no in-memory tool call. Reconstruct the SDK dispatch from its stored effect.
import "./handoff-loopback-only.mjs";
import assert from "node:assert/strict";
import { createDb } from "../../../packages/db/src/client.ts";
import { createArtifactStore, McpConnector } from "../../../packages/adapters/src/index.ts";
import { GMAIL_MCP_ENDPOINT } from "../../../packages/core/src/index.ts";
import { createEffectLedger } from "../../../packages/adapters/src/agent-session/tools/effects.ts";
import { createSendConfirmation } from "../../../packages/adapters/src/agent-session/tools/confirmation.ts";
import {
  buildToolSet,
  dispatchApproved,
} from "../../../packages/adapters/src/agent-session/tools/factory.ts";
import { connectorDefinitions } from "../../../packages/adapters/src/agent-session/tools/connector/catalog.ts";

const [directory, mailbox, effectId] = process.argv.slice(2);
const db = new URL(process.env.DATABASE_URL);
assert.equal(db.hostname, "127.0.0.1");
assert.match(db.pathname, /^\/m1_original_cards_\d+$/);
assert.equal(new URL(mailbox).hostname, "127.0.0.1");
const { prisma, pool } = createDb(db.href);
const artifacts = createArtifactStore(directory);
const effects = createEffectLedger(prisma);
const connector = new McpConnector(
  prisma,
  {},
  {
    artifacts,
    network: {
      resolveHostname: async () => [{ address: "203.0.113.10", family: 4 }],
      fetch: async (input, init) => {
        const url = new URL(input);
        assert.equal(url.hostname, "gmail.googleapis.com");
        assert.ok(url.pathname.startsWith("/gmail/"));
        const headers = new Headers(init.headers);
        headers.delete("host");
        return fetch(mailbox + url.pathname + url.search, { ...init, headers });
      },
    },
  },
  { providerFor: async (server) => ({ tokens: async () => ({ access_token: server.id }) }) },
);
try {
  const effect = await prisma.externalEffect.findUniqueOrThrow({ where: { id: effectId } });
  const run = await prisma.run.findUniqueOrThrow({ where: { id: effect.runId } });
  const thread = await prisma.thread.findUniqueOrThrow({ where: { id: run.threadId } });
  const assigned = await prisma.botMcpServer.findMany({
    where: { botId: run.botId, server: { endpoint: GMAIL_MCP_ENDPOINT } },
    include: { server: true },
  });
  assert.equal(
    assigned.length,
    1,
    "The fixture has one assigned Gmail sending connection for this agent",
  );
  const [{ server }] = assigned;
  const route = {
    connectorId: "mcp",
    resourceId: server.id,
    resourceRevision: server.revision,
    toolName: "send_message",
  };
  const signal = new AbortController().signal;
  const scope = {
    spaceId: run.spaceId,
    userId: run.userId,
    botId: run.botId,
    threadId: run.threadId,
    sessionId: run.id,
    roleId: thread.activeRecruitingRoleId,
    hideVendors: true,
  };
  const context = async () => ({
    ...scope,
    runId: run.id,
    operationId: run.id,
    traceId: run.id,
    signal,
  });
  const definitions = connectorDefinitions(
    { prisma, artifacts, effects, connector, context },
    [
      {
        name: "mcp__gmail__send_message",
        description: "Send email",
        inputSchema: { type: "object" },
        route,
        readOnly: false,
      },
    ],
    new Map([[route.resourceId, GMAIL_MCP_ENDPOINT]]),
  );
  const services = { effects, confirmation: createSendConfirmation({ prisma, effects }) };
  const set = buildToolSet(definitions, { services });
  const result = await dispatchApproved(set, effect, {
    scope,
    services,
    operationId: run.id,
    invocationId: effect.idempotencyKey,
    signal,
    progress() {},
    memo: { async getMemo() {}, async setMemo() {} },
  });
    if (process.argv.includes("--expect-unknown")) {
    assert.equal(result.details?.deliveryStatus, "unknown", JSON.stringify(result.details));
  } else {
    assert.equal(result.details?.emails?.[0]?.status, "sent", JSON.stringify(result.details));
  }
} finally {
  await connector.close();
  await prisma.$disconnect();
  await pool.end();
}
