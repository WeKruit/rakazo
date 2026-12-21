import { execFileSync, execSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { lookup } from "node:dns/promises";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { newConnectionsBlocked } from "@rakazo/adapters";
import { loadRootEnv } from "@rakazo/core/node/load-root-env";
import { PostgreSqlContainer } from "@testcontainers/postgresql";
import type { createApp } from "../../../../apps/api/src/app.ts";
import { handleCalendarFixture } from "./calendar-fixture.js";
import { actorRoleSql, isolatedDatabaseName, newRunId } from "./local-isolation.js";
import { runProcess } from "./process.js";

loadRootEnv();

const integration = process.argv.includes("--integration");
const e2e = process.argv.includes("--e2e");
// The e2e stack (API with the emulated email and connectors, a fresh database) kept running for a
// branch's own simulated-customer plays instead of the Playwright suite.
const serveMode = process.argv.includes("--serve");
const sandboxArg = process.argv.find((arg) => arg.startsWith("--sandbox="));
const specArg = process.argv.find((arg) => arg.startsWith("--spec="));
const grepArg = process.argv.find((arg) => arg.startsWith("--grep="));
const runtimeArg = process.argv.find((arg) => arg.startsWith("--runtime="));
const sandboxProvider = sandboxArg?.slice("--sandbox=".length) ?? "fake";
const e2eSpec = specArg?.slice("--spec=".length);
const crmGate = e2e && e2eSpec === "recruiting-global-journey-crm";
const e2eGrep = grepArg?.slice("--grep=".length);
const agentRuntime = runtimeArg?.slice("--runtime=".length) ?? "pi";

if (Number(integration) + Number(e2e) + Number(serveMode) !== 1) {
  throw new Error("Pass exactly one of --integration, --e2e or --serve");
}
// "desktop" runs the agent's commands as host processes: only for --serve on a branch backend,
// whose own Modal Sandbox is the boundary, so the agent's code really runs in plays.
if (
  !["fake", "e2b", "daytona", "box"].includes(sandboxProvider) &&
  !(serveMode && sandboxProvider === "desktop")
) {
  throw new Error('Sandbox must be "fake", "e2b", "daytona", or "box" ("desktop" with --serve)');
}
if (integration && sandboxProvider !== "fake") {
  throw new Error("Integration tests only support the fake sandbox");
}
if (!["claude", "pi", "scripted"].includes(agentRuntime)) {
  throw new Error('Runtime must be "claude", "pi" or "scripted"');
}
if (sandboxProvider === "e2b" && !process.env.E2B_API_KEY) {
  throw new Error("E2B_API_KEY is required when --sandbox=e2b");
}
if (sandboxProvider === "daytona" && !process.env.DAYTONA_API_KEY) {
  throw new Error("DAYTONA_API_KEY is required when --sandbox=daytona");
}
if (sandboxProvider === "box" && !process.env.BOX_API_KEY) {
  throw new Error("BOX_API_KEY is required when --sandbox=box");
}

async function main() {
  const mode = integration ? "integration" : serveMode ? "serve" : "e2e";
  const reportDir = path.resolve("test-report", mode);
  await mkdir(reportDir, { recursive: true });
  const container = process.env.INTEGRATION_DATABASE_URL
    ? localDatabase(process.env.INTEGRATION_DATABASE_URL)
    : await new PostgreSqlContainer("postgres:16-alpine").start();
  try {
    const databaseUrl = container.getConnectionUri();
    const apiPort = Number(process.env.API_PORT ?? 3110);
    const webPort = Number(process.env.WEB_PORT ?? 5180);
    // A branch backend serving its web pages through a tunnel signs in from that public origin.
    const webOrigin =
      (serveMode && process.env.HARNESS_WEB_ORIGIN) || `http://127.0.0.1:${webPort}`;

    process.env.DATABASE_URL = databaseUrl;
    process.env.REALTIME_DATABASE_URL = databaseUrl;
    process.env.VERIFY_DATABASE = "1";
    process.env.WAKEUP_DRIVER = crmGate ? "graphile" : "memory";
    process.env.SANDBOX_PROVIDER = sandboxProvider;
    process.env.AGENT_RUNTIME = agentRuntime;
    if (!integration) process.env.TICKET_BOARD_ENABLED = "true";
    // The data-access standard's statement budgets and provider rule fail requests in tests.
    if (!serveMode) process.env.RAKAZO_ENFORCE_READ_RULES = "1";
    // Playwright/E2E force the offline cloud-agent emulator; clear Cursor keys so cards never hit a live VM.
    process.env.CLOUD_AGENT_PROVIDER = "emulator";
    delete process.env.CURSOR_API_KEY;
    process.env.COMPOSIO_API_KEY = "";
    process.env.BETTER_AUTH_SECRET = "test-secret-test-secret-32chars!";
    process.env.ENCRYPTION_KEY = "test-encryption-key-test-encryption-key";
    process.env.SANDBOX_SUPERVISOR_TOKEN = "test-supervisor-token-test-32chars";
    process.env.SCREEN_PROXY_SECRET = "test-screen-proxy-secret-test-32chars";
    process.env.BETTER_AUTH_URL = webOrigin;
    process.env.WEB_ORIGIN = webOrigin;
    process.env.API_PORT = String(apiPort);
    process.env.API_URL = `http://127.0.0.1:${apiPort}`;
    process.env.API_PROXY_TARGET = `http://127.0.0.1:${apiPort}`;
    process.env.WEB_PORT = String(webPort);
    process.env.PLAYWRIGHT_BASE_URL = webOrigin;
    process.env.DATA_DIR = path.join(reportDir, "data");
    process.env.SIGNUPS_ENABLED = "true";
    // A served backend may be reachable from outside, so it keeps the caller's signup allowlist.
    process.env.SIGNUP_ALLOWLIST = serveMode ? (process.env.SIGNUP_ALLOWLIST ?? "") : "";
    process.env.CI = "1";
    // A served backend plays send journeys on the emulated outreach mail service, which takes any key.
    if (serveMode) process.env.INSTANTLY_API_KEY = "emulated-outreach-mail";

    const databaseCommand = async (statement: string) => {
      const result = await container.exec([
        "psql",
        "-U",
        container.getUsername(),
        "-d",
        "postgres",
        "-v",
        "ON_ERROR_STOP=1",
        "-c",
        statement,
      ]);
      if (result.exitCode !== 0) throw new Error("Isolated integration database operation failed");
    };
    // Production's restricted actor role exists before migrations run and holds only what they and
    // the release's actor activation grant it (no default privileges). Serve the API through the
    // same role, so a table the actor reads without a grant fails here, not on production
    // (gap board K11: message_feedback 12-10, account_mailbox_orders 12-13).
    const actorUrl = new URL(databaseUrl);
    if (!integration) {
      const sharedActor = process.env.RAKAZO_ACTOR_SHARED === "1";
      const password = sharedActor
        ? process.env.RAKAZO_ACTOR_PASSWORD
        : randomBytes(18).toString("hex");
      if (!password)
        throw new Error("RAKAZO_ACTOR_PASSWORD is required when the actor role is shared");
      await databaseCommand(actorRoleSql(password, sharedActor));
      actorUrl.username = "rakazo_actor";
      actorUrl.password = password;
    }

    if ((serveMode || crmGate) && process.env.BRANCH_IMAGE_PREBUILT === "1") {
      const cwd = path.resolve("packages/db");
      execFileSync(path.join(cwd, "node_modules/.bin/prisma"), ["migrate", "deploy"], {
        stdio: "inherit",
        env: process.env,
        cwd,
      });
    } else {
      execSync("pnpm --filter @rakazo/db generate", { stdio: "inherit", env: process.env });
      execSync("pnpm --filter @rakazo/db exec prisma migrate deploy", {
        stdio: "inherit",
        env: process.env,
        cwd: path.resolve("packages/db"),
      });
    }
    if (!integration) {
      execFileSync(path.resolve("node_modules/.bin/tsx"), ["prisma/rls/activate.ts"], {
        stdio: "inherit",
        env: { ...process.env, ACTOR_DATABASE_URL: actorUrl.toString() },
        cwd: path.resolve("packages/db"),
      });
      process.env.ACTOR_DATABASE_URL = actorUrl.toString();
    }

    if (integration) {
      const suites = [
        "packages/testkit/src/pi-offline.postgres.test.ts",
        "packages/testkit/src/usage-accounting.postgres.test.ts",
        "packages/db/src/history-retrieval.postgres.test.ts",
        "packages/domain/billing/work-metrics.postgres.test.ts",
        "packages/domain/conversations/message-embeddings.postgres.test.ts",
        "packages/db/src/message-thinking.postgres.test.ts",
        "packages/testkit/src/history-retrieval.postgres.test.ts",
        "packages/testkit/src/history-short-product.postgres.test.ts",
        "packages/testkit/src/computer-approval.postgres.test.ts",
        "packages/testkit/src/eval-history.postgres.test.ts",
        "packages/testkit/src/eval-customer-support.postgres.test.ts",
        "packages/testkit/src/journeys.postgres.test.ts",
        "packages/testkit/src/authorization.postgres.test.ts",
        "packages/testkit/src/attachments.postgres.test.ts",
        "packages/testkit/src/runs-list.postgres.test.ts",
        "packages/testkit/src/voice.postgres.test.ts",
        "packages/testkit/src/search.postgres.test.ts",
        "packages/testkit/src/connections.postgres.test.ts",
        "packages/testkit/src/bot-secrets.postgres.test.ts",
        "packages/db/src/space-membership.postgres.test.ts",
        "packages/domain/conversations/messaging.postgres.test.ts",
        "packages/domain/billing/billing.postgres.test.ts",
        "apps/api/src/billing.postgres.test.ts",
        "packages/memory/src/commit.postgres.test.ts",
        "packages/adapters/src/wakeup.postgres.test.ts",
        "packages/adapters/src/realtime.postgres.test.ts",
        "packages/adapters/src/job-reconciler.postgres.test.ts",
        "packages/adapters/src/cloud-agent.postgres.test.ts",
      ];
      // Each app reconciles all durable work in its database, including intentionally
      // unfinished fixture runs. Clone the pristine migrated schema so one suite
      // cannot execute another suite's backlog or wait for it during shutdown.
      const template = container.getDatabase().replaceAll('"', '""');
      const runId = newRunId();
      for (const [index, suite] of suites.entries()) {
        const database = isolatedDatabaseName(
          { runId, shard: "0", caseName: suite, sampleIndex: index, attempt: 1 },
          "l",
        );
        await databaseCommand(`CREATE DATABASE "${database}" TEMPLATE "${template}"`);
        const suiteUrl = new URL(databaseUrl);
        suiteUrl.pathname = `/${database}`;
        try {
          await runProcess("pnpm", ["exec", "vitest", "run", suite], {
            ...process.env,
            DATABASE_URL: suiteUrl.toString(),
            REALTIME_DATABASE_URL: suiteUrl.toString(),
            OPENROUTER_API_KEY: "",
            MODEL_API_KEY: "",
          });
        } finally {
          await databaseCommand(`DROP DATABASE IF EXISTS "${database}" WITH (FORCE)`);
        }
      }
      await writeSummary(reportDir, {
        ok: true,
        mode,
        sandbox: process.env.SANDBOX_PROVIDER,
        runtime: process.env.AGENT_RUNTIME,
      });
      return;
    }

    const [
      {
        ComposioEmulator,
        createWebProvider,
        EmailEmulator,
        PipedreamConnector,
        ThirdPartyConnectorEmulator,
      },
      { createApp },
    ] = await Promise.all([import("@rakazo/adapters"), import("../../../../apps/api/src/app.ts")]);
    const { serve } = await import("@hono/node-server");
    // A replay backend's mail goes out at once instead of the real two-minute pickup.
    const candidateInbox =
      serveMode && process.env.RAKAZO_SIM_GOOGLE_CANDIDATES === "1"
        ? (
            await import("../../../../infra/acceptance/fixtures/candidate-google-mail.mjs")
          ).candidateGoogleMail()
        : undefined;
    const candidateDocuments = candidateInbox
      ? (
          await import("../../../../infra/acceptance/fixtures/candidate-public-documents.mjs")
        ).candidatePublicDocuments()
      : undefined;
    const loopbackMail = process.env.RAKAZO_SIM_LOOPBACK_MAIL_ONLY === "1";
    const google = serveMode
      ? (await import("../../../../infra/acceptance/fixtures/isolated-google.mjs")).isolatedGoogle({
          ...candidateInbox,
          loopbackOrigin: loopbackMail ? webOrigin : undefined,
        })
      : undefined;
    const thirdParties = new ThirdPartyConnectorEmulator({ mailSendsAtOnce: serveMode, google });
    // The mailboxes a branch backend's send plays get, one per play (RAKAZO_FRESH_SENDER).
    if (serveMode)
      for (let n = 1; n <= 100; n++)
        thirdParties.instantly.addMailbox({ email: `sender${n}@branch-mail.example.test` });
    const journey = e2eSpec?.includes("recruiting-global-journey")
      ? new (
          await import("../recruiting-global-journey-fixture.js")
        ).RecruitingGlobalJourneyFixture(process.env.DATA_DIR!, process.env.ENCRYPTION_KEY!)
      : undefined;
    if (journey) {
      process.env.RECRUITING_JOURNEY_FIXTURE = "1";
      process.env.INSTANTLY_API_KEY = "offline-fixture-key";
      process.env.PI_DEFAULT_PROVIDER = "anthropic";
      process.env.PI_DEFAULT_MODEL = "claude-sonnet-5-5";
      process.env.ANTHROPIC_API_KEY = "offline-fixture-model-key";
      process.env.ANTHROPIC_BASE_URL = process.env.API_URL;
    }
    const { JourneyCrm, configureJourneyIdentity, journeyProviderTransport, journeyCrmHost } =
      await import("../journey-crm.js");
    const crm = crmGate ? new JourneyCrm((email) => journey?.campaignFor(email)) : undefined;
    if (crm) process.env.SIGNUP_ALLOWLIST = crm.email;
    const restoreIdentity = crm ? configureJourneyIdentity(process.env.API_URL!) : undefined;
    const emulatedProvider = journey ? journey.fetch(thirdParties.fetch) : thirdParties.fetch;
    if (loopbackMail) {
      const { checkMailHarness } = await import(
        "../../../../infra/acceptance/fixtures/loopback-mail.mjs"
      );
      checkMailHarness({
        webOrigin,
        liveHosts: process.env.HARNESS_LIVE_HOSTS,
        candidateInbox,
        crm,
      });
    }
    const pipedream = new PipedreamConnector(
      {
        clientId: "fake-client-id",
        clientSecret: "fake-client-secret",
        projectId: "fake-project-id",
        environment: "development",
        identitySecret: process.env.ENCRYPTION_KEY,
      },
      { fetch: thirdParties.fetch, resolveHostname: thirdParties.resolveHostname },
    );
    const email = new EmailEmulator();
    const handles = await createApp({
      databaseUrl,
      web: candidateDocuments?.web(createWebProvider),
      prisma: undefined,
      composio: new ComposioEmulator(),
      pipedream,
      email,
      remoteConnectors: loopbackMail
        ? { fetch: thirdParties.fetch, resolveHostname: thirdParties.resolveHostname }
        : crm
          ? journeyProviderTransport(process.env.API_URL!)
          : liveConnectors(emulatedProvider, thirdParties.resolveHostname),
      integrationsCatalogUrl: "https://catalog.example.test/",
    });
    journey?.bind(handles.prisma);
    // A branch backend given the judge's key checks people the way a deployment does.
    if (serveMode && process.env.TYPESAFE_API_KEY)
      await handles.judgeSettings
        .save(
          {
            provider: "typesafe",
            apiKey: process.env.TYPESAFE_API_KEY,
            ...(process.env.RAKAZO_LANGUAGE_CHECK_URL
              ? { languageUrl: process.env.RAKAZO_LANGUAGE_CHECK_URL }
              : {}),
          },
          {
            operationId: "harness.judge",
            traceId: "harness.judge",
            spaceId: "",
            userId: "",
            signal: AbortSignal.timeout(30_000),
          },
        )
        .then(
          () => console.log("judge saved"),
          (error) => console.log(`judge not saved: ${String(error)}`),
        );
    const sweep =
      serveMode && process.env.RAKAZO_SIM_MAIL_SWEEP_FIRST === "1"
        ? (
            await import("../../../../infra/acceptance/fixtures/mail-observation.mjs")
          ).mailSweepFixture(handles.prisma, () => thirdParties.instantly.outbox())
        : undefined;
    let activeRequests = 0;
    const requestWaiters = new Set<() => void>();
    const server = serve({
      fetch: async (request) => {
        const path = new URL(request.url).pathname;
        if (candidateDocuments && path === "/__e2e/candidate-documents")
          return candidateDocuments.handle(request, handles.prisma);
        if (sweep && path === "/__e2e/outreach-observation") return Response.json(sweep.receipts());
        if (sweep && path === "/api/v1/mail-push/instantly" && request.method === "POST") {
          const { isInstantlyPush } = await import("@rakazo/adapters");
          if (
            isInstantlyPush(
              request.headers.get("authorization") ?? undefined,
              process.env.INSTANTLY_API_KEY!,
            )
          ) {
            return sweep.push(request, (signed: Request) => handles.app.fetch(signed));
          }
        }
        if (crm && path.startsWith("/__e2e/issuer/")) return crm.identity(request, path);
        if (crm && path.startsWith("/__e2e/providers/")) {
          const [, , , host, ...segments] = path.split("/");
          if (host === journeyCrmHost) return crm.mcp(request);
          if (
            !host ||
            ![
              "api.instantly.ai",
              "mcp.instantly.ai",
              "mcp.exa.ai",
              "mcp.fullenrich.com",
              "calendarmcp.googleapis.com",
            ].includes(host)
          )
            return new Response(null, { status: 404 });
          return emulatedProvider(
            `https://${host}/${segments.join("/")}${new URL(request.url).search}`,
            {
              method: request.method,
              headers: request.headers,
              body:
                request.method === "GET" || request.method === "HEAD"
                  ? undefined
                  : await request.text(),
            },
          );
        }
        if (journey && path === "/v1/messages/count_tokens")
          return Response.json({ input_tokens: 12 });
        if (journey && new URL(request.url).pathname === "/v1/messages") {
          const data = await request.json();
          const { journeyModelResponse } = await import("../journey-model.js");
          try {
            return journeyModelResponse(
              data.model,
              data.stream,
              await journey.modelResponse(
                data.messages,
                JSON.parse(data.metadata.user_id).session_id,
              ),
            );
          } catch (error) {
            console.error("Offline recruiting model:", error);
            return Response.json(
              {
                type: "error",
                error: {
                  type: "invalid_request_error",
                  message: "Offline recruiting model failed",
                },
              },
              { status: 400 },
            );
          }
        }
        if (journey && new URL(request.url).pathname === "/__e2e/recruiting-records")
          return Response.json(journey.records);
        if (new URL(request.url).pathname === "/__e2e/emails") {
          return Response.json(email.sent, { headers: { "cache-control": "no-store" } });
        }
        // What one synthetic recipient's own inbox received from the mail service, test previews
        // included (test: true); GET ?address=<email>.
        if (
          serveMode &&
          request.method === "GET" &&
          new URL(request.url).pathname === "/__e2e/recipient-mail"
        )
          return Response.json(
            thirdParties.instantly.recipientMailbox(
              new URL(request.url).searchParams.get("address") ?? "",
            ),
            { headers: { "cache-control": "no-store" } },
          );
        // A served backend's outreach mail: the simulated candidates read what reached them and
        // answer it (POST {replyTo, text}), as a person replying in their own mail client.
        if (serveMode && new URL(request.url).pathname === "/__e2e/outreach") {
          if (request.method !== "POST")
            return Response.json(thirdParties.instantly.outbox(), {
              headers: { "cache-control": "no-store" },
            });
          const body = (await request.json()) as {
            replyTo?: string;
            text?: string;
            newSubject?: string;
            autoReply?: boolean;
          };
          try {
            const received = thirdParties.instantly.receive({
              ...(body.autoReply === true ? { autoReply: true } : {}),
              replyTo: String(body.replyTo ?? ""),
              text: String(body.text ?? ""),
              newSubject: typeof body.newSubject === "string" ? body.newSubject.trim() : undefined,
            });
            if (sweep) await sweep.original(received);
            return Response.json(received);
          } catch (error) {
            return Response.json({ message: String(error) }, { status: 404 });
          }
        }
        if (candidateInbox && path === "/__e2e/candidate-google-mail") {
          try {
            if (request.method === "GET")
              return Response.json(
                candidateInbox.read(new URL(request.url).searchParams.get("address")),
                { headers: { "cache-control": "no-store" } },
              );
            if (request.method !== "POST") return new Response(null, { status: 405 });
            const input = (await request.json()) as {
              addresses?: string[];
              address?: string;
              replyTo?: string;
              text?: string;
              newSubject?: string;
              serverId?: string;
            };
            if (input.addresses) {
              candidateInbox.register(input.addresses);
              return Response.json({ registered: input.addresses.length });
            }
            const server =
              input.serverId &&
              (await handles.prisma.mcpServer.findFirst({
                where: {
                  id: input.serverId,
                  endpoint: "https://gmailmcp.googleapis.com/mcp/v1",
                  enabled: true,
                },
                select: { id: true, spaceId: true, userId: true },
              }));
            const original = candidateInbox
              .read(input.address)
              .find((m) => m.id === input.replyTo && m.ue_type !== 2);
            if (!server || !original)
              throw Error("The recipient has no such original on this connection.");
            const { gmailSendersInThreads } = await import(
              "../../../adapters/src/recruiting-checkin-mail.js"
            );
            const threads = await gmailSendersInThreads(
              handles.prisma,
              new Map([[server.id, new Set<string>([original.thread_id])]]),
              new Date(0),
              500,
            );
            if (!threads.length) throw Error("The sending role has no receipt on this connection.");
            const letter = candidateInbox.reply(input.address, input);
            const { receiveGmailPush } = await import("../../../adapters/src/mail-push.js");
            const data = Buffer.from(JSON.stringify({ emailAddress: original.eaccount })).toString(
              "base64",
            );
            await receiveGmailPush(handles, new Map([[original.eaccount, [server]]]), {
              message: { data },
            });
            return Response.json(letter);
          } catch (error) {
            return Response.json({ message: String(error) }, { status: 400 });
          }
        }
        if (serveMode && request.method === "GET" && path === "/__e2e/google-mail") {
          const deliveryEvidence = new URL(request.url).searchParams.get("view") === "delivery";
          if (deliveryEvidence && !(candidateInbox && loopbackMail))
            return new Response(null, { status: 403 });
          return Response.json(google!.mailReceipts({ deliveryEvidence }), {
            headers: { "cache-control": "no-store" },
          });
        }
        if (
          candidateInbox &&
          loopbackMail &&
          request.method === "POST" &&
          path === "/__e2e/google-mail"
        ) {
          const cards = await request.json();
          if (
            !Array.isArray(cards) ||
            !cards.every(
              (card) =>
                typeof card?.messageId === "string" &&
                typeof card.groupId === "string" &&
                typeof card.toolCallId === "string",
            )
          )
            return new Response(null, { status: 400 });
          const { panelApprovalDrafts } = await import(
            "../../../../infra/acceptance/fixtures/panel-mailbox.mjs"
          );
          return Response.json(
            await panelApprovalDrafts(
              handles.prisma,
              cards,
              google!.mailReceipts().accounts,
              new Set(candidateInbox.inbox.keys()),
            ),
            { headers: { "cache-control": "no-store" } },
          );
        }
        // A served backend's calendar: a play allows access on the emulated consent screen (POST
        // {authorizationUrl} → the redirect back with its code) and reads what was booked (GET).
        if (serveMode && new URL(request.url).pathname === "/__e2e/calendar") {
          return handleCalendarFixture(
            request,
            thirdParties.googleCalendar,
            (url) => google!.consent(url).href,
          );
        }
        activeRequests += 1;
        try {
          return await handles.app.fetch(request);
        } finally {
          activeRequests -= 1;
          if (activeRequests === 0) {
            for (const resolve of requestWaiters) resolve();
            requestWaiters.clear();
          }
        }
      },
      port: apiPort,
      // A served backend in a remote sandbox is reached through its tunnel, not loopback.
      hostname: process.env.HARNESS_HOST ?? "127.0.0.1",
    });
    await waitForHealth(`http://127.0.0.1:${apiPort}/health`, 15_000);

    try {
      if (crm && journey) {
        const worker = spawn(
          process.execPath,
          ["--import", "tsx", "packages/testkit/src/cli/journey-worker.ts"],
          {
            env: { ...process.env, GRAPHILE_WORKER_CONCURRENCY: "4" },
            stdio: ["ignore", "inherit", "inherit"],
          },
        );
        try {
          const { runGlobalCrmGate } = await import(
            "../../../../infra/acceptance/fixtures/global-recruiting-offline.mjs"
          );
          const evidence = await runGlobalCrmGate({
            api: process.env.API_URL!,
            origin: webOrigin,
            owner: crm.email,
            records: journey.records,
          });
          const reads = [...crm.reads].sort();
          await writeSummary(reportDir, {
            ok: true,
            workerPid: worker.pid,
            source: "offline authorized MCP",
            reads,
            evidence,
          });
          console.log(
            "Global recruiting release gate:",
            evidence.length,
            "comparisons",
            JSON.stringify(reads),
          );
        } finally {
          worker.kill("SIGTERM");
          await new Promise<void>((resolve) =>
            worker.exitCode !== null ? resolve() : worker.once("exit", () => resolve()),
          );
          restoreIdentity?.();
        }
        return;
      }
      if (serveMode) {
        // Pages already built into apps/web/dist, served on the tunnelled origin like staging's.
        const pages = process.env.HARNESS_WEB_ORIGIN
          ? spawn(
              process.execPath,
              [
                "node_modules/vite/bin/vite.js",
                "preview",
                "--configLoader",
                "runner",
                "--strictPort",
              ],
              {
                cwd: path.resolve("apps/web"),
                stdio: "inherit",
                env: {
                  ...process.env,
                  API_PROXY_TARGET: `http://127.0.0.1:${apiPort}`,
                  RAKAZO_ALLOWED_HOSTS: new URL(webOrigin).host,
                },
              },
            )
          : undefined;
        if (pages) {
          await waitForHealth(`http://127.0.0.1:${webPort}/app/`, 30_000);
          await waitForHealth(`http://127.0.0.1:${webPort}/ready`, 10_000);
        }
        console.log(`SERVING api=http://127.0.0.1:${apiPort}`);
        await new Promise<void>((resolve) => {
          process.once("SIGINT", resolve);
          process.once("SIGTERM", resolve);
        });
        pages?.kill();
        return;
      }
      try {
        await runProcess(
          "pnpm",
          [
            "--filter",
            "@rakazo/web",
            "exec",
            "playwright",
            "test",
            ...(journey ? ["--config", "playwright.journey.config.ts"] : []),
            ...(e2eSpec ? [e2eSpec] : []),
            ...(e2eGrep ? ["--grep", e2eGrep] : []),
          ],
          {
            ...process.env,
            CI: "1",
            // Pin English so e2e selectors match source messages regardless of runner locale.
            VITE_DEFAULT_UI_LOCALE: "en",
          },
        );
      } catch (error) {
        const failedRuns = await handles.prisma.run.findMany({
          where: { status: "failed" },
          select: { id: true, error: true },
        });
        if (failedRuns.length) console.error("Failed agent runs:", failedRuns);
        throw error;
      }
      await writeSummary(reportDir, {
        ok: true,
        mode,
        sandbox: process.env.SANDBOX_PROVIDER,
        runtime: process.env.AGENT_RUNTIME,
        apiPort,
        webPort,
      });
    } finally {
      const cleanupErrors: unknown[] = [];
      const computers = await managedComputers(handles).catch((error) => {
        cleanupErrors.push(error);
        return [];
      });
      await new Promise<void>((resolve) => server.close(() => resolve()));
      if (activeRequests > 0) {
        await new Promise<void>((resolve) => requestWaiters.add(resolve));
      }
      await handles.stop().catch(() => undefined);
      for (let index = 0; index < computers.length; index += 4) {
        const results = await Promise.allSettled(
          computers.slice(index, index + 4).map((computer) =>
            handles.sandbox.destroy(
              {
                id: computer.providerRef!,
                botId: computer.homeKey,
                kind: computer.kind as "e2b" | "daytona" | "box",
                providerRef: computer.providerRef!,
              },
              {
                operationId: "e2e-cleanup",
                traceId: "e2e-cleanup",
                spaceId: computer.spaceId,
                userId: computer.userId,
                signal: new AbortController().signal,
              },
            ),
          ),
        );
        for (const result of results) {
          if (result.status === "rejected") cleanupErrors.push(result.reason);
        }
      }
      if (cleanupErrors.length) {
        console.error(
          new AggregateError(cleanupErrors, "Could not destroy every managed test sandbox"),
        );
        process.exitCode = 1;
      }
    }
  } finally {
    await container.stop().catch(() => undefined);
  }
}

type AppHandles = Awaited<ReturnType<typeof createApp>>;

/**
 * A branch backend reaches the real services named in HARNESS_LIVE_HOSTS (such as the people
 * search), with the keys its caller passed; every other connector host stays emulated.
 */
function liveConnectors(
  fetch: typeof globalThis.fetch,
  resolveHostname: (hostname: string) => Promise<{ address: string; family: number }[]>,
) {
  const live = new Set(
    (serveMode ? (process.env.HARNESS_LIVE_HOSTS ?? "") : "")
      .split(",")
      .map((host) => host.trim())
      .filter(Boolean),
  );
  const emulatedFetch: typeof fetch = (input, init) => {
    if (serveMode && process.env.FAULT_INJECTION === "true" && newConnectionsBlocked()) {
      console.warn("Test connector request interrupted by the active network fault.");
      const cause = Object.assign(new Error("Connection timed out"), { code: "ETIMEDOUT" });
      throw new TypeError("fetch failed", { cause });
    }
    return fetch(input, init);
  };
  if (!live.size) return { fetch: emulatedFetch, resolveHostname };
  const hostOf = (input: string | URL | Request) =>
    new URL(typeof input === "string" || input instanceof URL ? input : input.url).hostname;
  return {
    fetch: ((input, init) =>
      live.has(hostOf(input))
        ? globalThis.fetch(input, init)
        : emulatedFetch(input, init)) as typeof globalThis.fetch,
    resolveHostname: (hostname: string) =>
      live.has(hostname)
        ? lookup(hostname, { all: true, verbatim: true })
        : resolveHostname(hostname),
  };
}

async function managedComputers(handles: AppHandles) {
  if (!["e2b", "daytona", "box"].includes(sandboxProvider)) return [];
  return handles.prisma.computer.findMany({
    where: { providerRef: { not: null } },
    select: { homeKey: true, kind: true, providerRef: true, userId: true, spaceId: true },
  });
}

async function writeSummary(reportDir: string, summary: Record<string, unknown>) {
  await writeFile(
    path.join(reportDir, "summary.json"),
    JSON.stringify({ ...summary, at: new Date().toISOString() }, null, 2),
  );
}

async function waitForHealth(url: string, ms: number) {
  const start = Date.now();
  let last = "";
  while (Date.now() - start < ms) {
    try {
      const res = await fetch(url);
      if (res.ok) return;
      last = `${res.status}`;
    } catch (error) {
      last = error instanceof Error ? error.message : String(error);
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`API health check failed for ${url}: ${last}`);
}

main().then(
  () => process.exit(process.exitCode ?? 0),
  (error) => {
    console.error(error);
    process.exit(1);
  },
);

/**
 * A scratch database on this machine instead of a Docker container, for hosts that have
 * PostgreSQL but no Docker, such as the release checkout. Refuses anything but localhost so a
 * shared or production database can never receive the fixtures or the DROP DATABASE calls.
 */
function localDatabase(url: string) {
  const parsed = new URL(url);
  if (!["localhost", "127.0.0.1", "::1", "[::1]"].includes(parsed.hostname))
    throw new Error("INTEGRATION_DATABASE_URL must point at a local scratch database");
  const admin = new URL(url);
  admin.pathname = "/postgres";
  return {
    getConnectionUri: () => url,
    getDatabase: () => decodeURIComponent(parsed.pathname.slice(1)),
    getUsername: () => decodeURIComponent(parsed.username),
    async exec(command: string[]) {
      // Same psql call the container runs, against this server's maintenance database.
      const statement = command.at(-1)!;
      try {
        execFileSync("psql", [admin.toString(), "-v", "ON_ERROR_STOP=1", "-c", statement], {
          stdio: "ignore",
        });
        return { exitCode: 0 };
      } catch {
        return { exitCode: 1 };
      }
    },
    stop: async () => undefined,
  };
}
