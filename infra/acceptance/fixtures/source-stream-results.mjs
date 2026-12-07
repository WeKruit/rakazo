import assert from "node:assert/strict";
import { once } from "node:events";
import { writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { join } from "node:path";
import { readPeopleSearchEvents } from "../../../packages/adapters/src/recruiting/search/people-search-runs.ts";
import { JourneyCrm, journeyCrmHost } from "../../../packages/testkit/src/journey-crm.ts";
import { handoffServices } from "./hiring-handoff-services.mjs";

const { expect } = createRequire(
  new URL("../../../packages/testkit/package.json", import.meta.url),
)("@playwright/test");
const previews = ["Casey Source Author", "Drew Document Owner", "Jordan Source Author"];
const finalNames = ["Morgan Verified", "Taylor Pending"];
const sse = (id, event, data) =>
  `id: ${id}\nevent: agent_run.${event}\ndata: ${JSON.stringify(data)}\n\n`;

export async function openSourceReplay(runId, log) {
  const received = [];
  const arrived = Promise.withResolvers(),
    release = Promise.withResolvers();
  const source = (id, title) =>
    sse(id, "source.added", { title, url: `https://source.example.test/${id}` });
  const samples = [
    sse("start", "started", {}) +
      source("A", previews[0]) +
      source("B", previews[1]) +
      source("B", previews[1]),
    source("A", previews[0]) + source("C", previews[2]),
    source("D", "Late Source Preview"),
  ];
  const runPath = `/agent/runs/${runId}`;
  const terminal = {
    id: runId,
    status: "completed",
    costDollars: { total: 0 },
    output: {
      structured: {
        people: finalNames.map((name, i) => ({
          name,
          linkedin_url: `https://www.linkedin.com/in/src09-${i}`,
          match_score: i ? 74 : 93,
          match_tier: i ? "Partial" : "Strong",
          fit_reasons: i
            ? "The profile gives no production tenure."
            : "The profile records eight years running production systems.",
          hard_criteria: [
            {
              id: "experience",
              verification_method: "profile",
              status: i ? "insufficient" : "confirmed",
              evidence: i
                ? "No dated experience is listed."
                : "Eight years of running production systems.",
              source_urls: [`https://www.linkedin.com/in/src09-${i}`],
            },
          ],
        })),
      },
      grounding: finalNames.map((_, i) => ({
        field: `structured.people[${i}].hard_criteria[0]`,
        citations: [{ url: `https://www.linkedin.com/in/src09-${i}` }],
      })),
    },
  };
  let finished = false,
    batch = 0;
  const server = createServer(async (req, res) => {
    if (req.headers["x-api-key"] !== "loopback-fixture") {
      res.writeHead(403).end();
      return;
    }
    const call = { method: req.method, path: req.url, after: req.headers["last-event-id"] ?? null };
    received.push(call);
    if (req.method === "POST" && req.url === "/agent/runs") {
      for await (const _ of req) {
      }
      res
        .writeHead(200, { "content-type": "application/json" })
        .end(JSON.stringify({ id: runId, status: "running" }));
      return;
    }
    if (req.method === "GET" && req.url === runPath) {
      call.status = finished ? "completed" : "running";
      res
        .writeHead(200, { "content-type": "application/json" })
        .end(JSON.stringify(finished ? terminal : { id: runId, status: "running" }));
      return;
    }
    if (
      req.method === "GET" &&
      req.url === `${runPath}/events` &&
      req.headers.accept === "text/event-stream" &&
      batch < samples.length
    ) {
      const index = batch++;
      if (index === 2) {
        arrived.resolve();
        await release.promise;
      }
      call.raw = samples[index];
      res.writeHead(200, { "content-type": "text/event-stream" }).end(call.raw);
      return;
    }
    res.writeHead(404).end();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const origin = `http://127.0.0.1:${server.address().port}`;
  const fetchNative = (input, init) => {
    const url = new URL(input);
    assert.equal(url.origin, "https://api.exa.ai");
    return fetch(origin + url.pathname, init);
  };
  return {
    terminal,
    received,
    fetch: fetchNative,
    readEvents: (id, after, options = {}) =>
      readPeopleSearchEvents(id, after, {
        ...options,
        apiKey: "loopback-fixture",
        fetch: fetchNative,
      }),
    beginTerminal() {
      finished = true;
    },
    arrived: arrived.promise,
    release: () => release.resolve(),
    async close() {
      release.resolve();
      await writeFile(
        join(log, "source-provider-receipts.json"),
        JSON.stringify({ received, terminal }, null, 2),
        { mode: 0o600 },
      );
      await new Promise((r) => server.close(r));
    },
  };
}

// Observe the existing customer service's actual MCP responses without changing its data or grants.
export async function openStreamCrm(directory) {
  const services = await handoffServices(new JourneyCrm(() => undefined, true));
  const provider = services.crm;
  const serve = provider.mcp.bind(provider);
  const calls = [];
  let catalog = [];
  let verifiedHeaders;
  // The independent reader reuses the same loopback member's grant for read-only MCP requests.
  async function customerRead(method, params) {
    assert.ok(verifiedHeaders);
    const headers = new Headers(verifiedHeaders);
    headers.delete("content-length");
    headers.set("x-fixture-observer", "customer");
    const observed = await services.transport.fetch(`https://${journeyCrmHost}/mcp`, {
      method: "POST",
      headers,
      body: JSON.stringify({ jsonrpc: "2.0", id: "customer-read", method, params }),
    });
    assert.ok(observed.ok);
    return (await observed.json()).result;
  }
  provider.mcp = async (request) => {
    const input = await request.clone().json();
    const by =
      request.headers.get("x-fixture-observer") === "customer" ? "customer-observer" : "product";
    const receipt = input.method === "tools/call" ? { tool: input.params.name, by } : null;
    if (receipt) calls.push(receipt);
    const response = await serve(request);
    if (!verifiedHeaders && response.ok && receipt?.tool === "list_crm_memberships") {
      verifiedHeaders = new Headers(request.headers);
    }
    if (input.method === "tools/list" && response.ok) {
      const { result } = await response.clone().json();
      catalog = result.tools.map((t) => ({
        name: t.name,
        readOnly: t.annotations?.readOnlyHint === true,
      }));
    }
    if (receipt) {
      receipt.status = response.status;
      if (receipt.tool === "list_crm_candidates") {
        const { p_org, p_client, p_role } = input.params.arguments;
        Object.assign(receipt, { organization: p_org, client: p_client, role: p_role });
        if (response.ok) {
          const data = (await response.clone().json()).result.structuredContent.data;
          receipt.total = data.total;
          receipt.people = data.rows.map((r) => ({
            id: r.candidate_id,
            roleId: r.role_spec_id,
            name: r.full_name,
          }));
        }
      }
    }
    return response;
  };
  return {
    email: provider.email,
    transport: services.transport,
    async openRole(rpc, teamId) {
      const { items } = await rpc("groups/page");
      const account = items.find((g) => g.id.startsWith("recruiting-global-"));
      const team = items.find((g) => g.id === teamId);
      assert.ok(account && team);
      const accountScope = { groupId: account.id };
      const memberships = await rpc("recruiting/crmData", {
        ...accountScope,
        operation: "memberships",
      });
      const ready = memberships.sources.find((s) => s.status === "ready");
      assert.ok(ready, "The verified recruiter must have a CRM membership");
      await customerRead("tools/list", {});
      const source = {
        serverId: ready.serverId,
        serverRevision: ready.serverRevision,
        organizationId: ready.memberships[0].organizationId,
      };
      const roles = await rpc("recruiting/crmData", {
        ...accountScope,
        ...source,
        operation: "roles",
      });
      assert.equal(roles.items.length, 2);
      const chosen = roles.items.find((r) => r.roleLabel === "Fixture Designer");
      const other = roles.items.find((r) => r.roleLabel === "Fixture Analyst");
      assert.ok(chosen && other && chosen.crmRoleId !== other.crmRoleId);
      const open = (chosen) =>
        rpc("groups/create", {
          name: chosen.roleLabel,
          botIds: team.members.map((m) => m.botId),
          crmRoleReference: {
            sourceId: source.serverId,
            serverRevision: source.serverRevision,
            organizationId: source.organizationId,
            crmRoleId: chosen.crmRoleId,
          },
        });
      const group = await open(chosen);
      const assignments = await rpc("mcp/assignments/list", { botId: group.members[0].botId });
      const assignment = assignments.find((a) => a.serverId === source.serverId);
      assert.ok(assignment && !assignment.allowAllTools);
      assert.ok(assignment.allowedTools.includes("list_crm_candidates"));
      const workspace = await rpc("recruiting/getWorkspace", { threadId: group.threadId });
      const target = workspace.crmTarget.target;
      assert.equal(target.organizationId, source.organizationId);
      assert.equal(target.mcpServerId, source.serverId);
      assert.equal(target.crmRoleId, chosen.crmRoleId);
      const customerRoster = async (selected = chosen, expectedName = "Morgan Lane") => {
        const start = calls.length;
        const view = await rpc("recruiting/crmData", {
          ...accountScope,
          ...source,
          operation: "candidates",
          crmRoleId: selected.crmRoleId,
        });
        assert.equal(view.selectedRole.crmRoleId, selected.crmRoleId);
        const raw = calls
          .slice(start)
          .findLast(
            (c) =>
              c.tool === "list_crm_candidates" &&
              c.by === "product" &&
              c.status === 200 &&
              c.organization === target.organizationId &&
              c.client === selected.clientLabel &&
              c.role === selected.roleLabel,
          );
        assert.ok(raw, "The customer service must answer this exact role read");
        assert.equal(raw.total, 1);
        assert.deepEqual(
          raw.people.map((r) => [r.roleId, r.name]),
          [[selected.crmRoleId, expectedName]],
        );
        assert.deepEqual(
          view.items.map((p) => p.candidateId),
          raw.people.map((p) => p.id),
        );
        const independent = await customerRead("tools/call", {
          name: "list_crm_candidates",
          arguments: {
            p_org: source.organizationId,
            p_client: selected.clientLabel,
            p_role: selected.roleLabel,
            p_limit: 10,
            p_offset: 0,
          },
        });
        const roster = independent.structuredContent.data;
        assert.equal(roster.total, raw.total);
        assert.deepEqual(
          roster.rows.map((p) => [p.candidate_id, p.role_spec_id, p.full_name]),
          raw.people.map((p) => [p.id, p.roleId, p.name]),
        );
        const customerReceipt = calls
          .slice(start)
          .findLast(
            (c) =>
              c.by === "customer-observer" &&
              c.tool === "list_crm_candidates" &&
              c.role === selected.roleLabel,
          );
        assert.ok(customerReceipt);
        assert.deepEqual(customerReceipt.people, raw.people);
        return customerReceipt;
      };
      return {
        group,
        workspace,
        assignment: {
          allowAllTools: assignment.allowAllTools,
          allowedTools: assignment.allowedTools,
        },
        customerRoster,
        before: await customerRoster(),
        openOther: async () => ({
          group: await open(other),
          roster: await customerRoster(other, "Avery Analyst"),
        }),
      };
    },
    async close() {
      services.close();
      await writeFile(
        join(directory, "crm-provider-receipts.json"),
        JSON.stringify({ catalog, calls }, null, 2),
        { mode: 0o600 },
      );
    },
    assertReadOnly() {
      assert.ok(catalog.length && catalog.every((tool) => tool.readOnly));
      const allowed = new Set(catalog.map((tool) => tool.name));
      assert.ok(
        calls.every((c) => allowed.has(c.tool)),
        "Every attempted CRM tool must belong to the read-only catalog",
      );
      return catalog;
    },
  };
}

export async function verifyStreamCrmEmail(app, origin, email, mails) {
  const headers = { origin, "content-type": "application/json" };
  const sent = await app.request("/api/auth/send-verification-email", {
    method: "POST",
    headers,
    body: JSON.stringify({ email, callbackURL: `${origin}/sign-in` }),
  });
  assert.ok(sent.ok);
  const link = mails.sent
    .find((m) => JSON.stringify(m.to).includes(email))
    ?.text.split(/\s+/)
    .find((s) => s.startsWith("http") && s.includes("verify"));
  assert.ok(link, "The synthetic mailbox must receive the normal verification link");
  const url = new URL(link);
  assert.equal(url.origin, origin);
  const verified = await app.request(url.pathname + url.search, { headers, redirect: "manual" });
  assert.ok(verified.ok || verified.status === 302);
}

export async function observeSourceStream({
  pages,
  observations,
  prisma,
  scope,
  provider,
  collect,
  facts,
  disconnectMobile,
  rpc,
  group,
  origin,
  boundRole,
  crmService,
  directory,
  effectId,
  evidence,
  recruiterWords,
}) {
  const [desktop, mobile] = pages,
    view = (page) => page.getByRole("main");
  const progress = (page) =>
    view(page)
      .locator("p")
      .filter({ hasText: /\d+ shortlisted candidates/ });
  const roleRows = async () => ({
    pages: await prisma.recruitingCandidatePage.count({ where: { roleId: scope.roleId } }),
    occurrences: await prisma.recruitingCandidateOccurrence.count({
      where: { roleId: scope.roleId },
    }),
    people: await prisma.recruitingCandidate.count({ where: { roleId: scope.roleId } }),
  });
  const receipt = async () =>
    (await prisma.externalEffect.findUniqueOrThrow({ where: { id: effectId } })).result;
  const record = { progress: [], reopened: [] };
  evidence.sourceStream = record;
  const snap = async (page, stage) =>
    page.screenshot({ path: join(directory, `stream-${stage}-${page.viewportSize().width}.png`) });
  const preview = async (expected) => {
    const priorReads = observations.map((o) => o.candidateReads);
    await collect();
    const native = (await receipt()).recruitingSearchPreview;
    assert.ok(native, "poll must persist its original event cursor");
    const state = await facts();
    assert.equal(state.sourceProgress.sources, native.sources);
    for (const [i, page] of pages.entries()) {
      await expect.poll(() => observations[i].candidateReads).toBeGreaterThan(priorReads[i]);
      await expect(progress(page)).toContainText("0 shortlisted candidates");
      if (expected === 2) await expect(progress(page)).toContainText(" · ");
      for (const title of previews)
        await expect(view(page).getByText(title, { exact: true })).toHaveCount(0);
      await snap(page, `sources-${expected}`);
    }
    const db = await roleRows();
    assert.deepEqual(db, { pages: 0, occurrences: 0, people: 0 });
    record.progress.push({
      expected,
      observed: native.sources,
      cursor: native.cursor,
      verified: state.verifiedAwaitingPresentation ?? 0,
      db,
      browser: await Promise.all(pages.map((page) => progress(page).innerText())),
    });
  };
  await preview(2);
  await preview(3);
  await writeFile(
    join(directory, "source-progress-before-terminal.json"),
    JSON.stringify(record.progress, null, 2),
    { mode: 0o600 },
  );

  const failed = mobile.waitForEvent(
    "requestfailed",
    (req) => new URL(req.url()).pathname === "/rpc/spaces/subscribe",
  );
  await mobile.context().setOffline(true);
  await expect.poll(() => mobile.evaluate(() => navigator.onLine)).toBe(false);
  disconnectMobile();
  await failed;
  const offlineReads = observations[1].candidateReads,
    previousStream = observations[1].stream;
  const late = collect();
  await Promise.race([
    provider.arrived,
    new Promise((_, reject) =>
      AbortSignal.timeout(15000).addEventListener(
        "abort",
        () => reject(Error("Delayed native source replay was not requested.")),
        { once: true },
      ),
    ),
  ]);
  provider.beginTerminal();
  try {
    await collect();
  } finally {
    provider.release();
    await late;
  }
  const showFinal = async (page) => {
    await expect(progress(page)).toContainText("0 shortlisted candidates", { timeout: 15000 });
    await expect(progress(page)).not.toContainText("Source updates");
    for (const name of finalNames)
      await expect(view(page).getByRole("button", { name: `View ${name}`, exact: true })).toBeVisible();
    for (const [name, status] of [
      [finalNames[0], "Meets requirements"],
      [finalNames[1], "More evidence needed"],
    ]) {
      const row = view(page)
        .getByRole("row")
        .filter({ has: page.getByRole("button", { name: `View ${name}`, exact: true }) });
      await expect(row.getByText(status, { exact: true })).toBeVisible();
    }
    for (const name of [...previews, "Late Source Preview"])
      await expect(view(page).getByText(name, { exact: true })).toHaveCount(0);
  };
  await showFinal(desktop);
  await expect(
    view(mobile).getByRole("button", { name: `View ${boundRole.before.people[0].name}`, exact: true }),
  ).toBeVisible();
  for (const name of finalNames)
    await expect(view(mobile).getByRole("button", { name: `View ${name}`, exact: true })).toHaveCount(0);
  assert.equal(observations[1].candidateReads, offlineReads);
  await snap(desktop, "terminal");
  await snap(mobile, "offline");
  await mobile.context().setOffline(false);
  await showFinal(mobile);
  await expect.poll(() => observations[1].stream).toBeGreaterThan(previousStream);
  await expect.poll(() => observations[1].candidateReads).toBeGreaterThan(offlineReads);
  await snap(mobile, "reconnected");
  for (const page of pages)
    assert.equal(await page.evaluate(() => performance.getEntriesByType("navigation").length), 1);
  const original = await receipt();
  const terminalId = original.recruitingTerminalEffectId;
  assert.ok(terminalId);
  assert.equal(original.recruitingSearchPreview.cursor, "C");
  const n = provider.received.length;
  await collect();
  assert.equal(provider.received.length, n);
  assert.equal((await receipt()).recruitingTerminalEffectId, terminalId);
  assert.deepEqual(await roleRows(), { pages: 1, occurrences: 2, people: 2 });
  const population = await prisma.recruitingCandidate.findMany({
    where: { roleId: scope.roleId },
    select: { candidateKey: true, creditedRequestId: true },
    orderBy: { candidateKey: "asc" },
  });
  assert.deepEqual(
    population.map((p) => p.creditedRequestId),
    [(await facts()).requestId, null],
  );
  const from = await prisma.recruitingCandidateOccurrence.findMany({
    where: { roleId: scope.roleId },
    select: { profileSourceEffectId: true },
  });
  assert.ok(from.every((p) => p.profileSourceEffectId === terminalId));
  const after = await facts();
  assert.equal(after.verifiedAwaitingPresentation, 1);
  assert.equal(after.counted, 0);
  assert.equal(after.sourceProgress, undefined);
  assert.deepEqual(
    provider.received.filter((r) => r.raw).map((r) => r.after),
    [null, "B", "C"],
  );
  assert.equal(provider.received.filter((r) => r.method === "POST").length, 1);
  record.terminal = {
    terminalId,
    population,
    counts: await roleRows(),
    progress: after,
    afterLateCursor: original.recruitingSearchPreview.cursor,
    extraProviderRequestsOnReplay: provider.received.length - n,
  };
  record.reconnect = {
    offlineReads,
    newReads: observations[1].candidateReads,
    streamsBefore: previousStream,
    streamsAfter: observations[1].stream,
  };
  record.crmTarget = boundRole.workspace.crmTarget.target;
  const customer = boundRole.before.people[0];
  const directoryRows = await rpc("recruiting/roleCandidates", {
    groupId: group.id,
    threadId: group.threadId,
    limit: 10,
  });
  assert.equal(directoryRows.crmStatus, "ok");
  assert.equal(directoryRows.crmCountsComplete, true);
  assert.deepEqual(
    directoryRows.items
      .filter((p) => p.sourced && !p.crm)
      .map((p) => p.name)
      .sort(),
    [...finalNames].sort(),
  );
  assert.deepEqual(
    directoryRows.items.filter((p) => p.crm && !p.sourced).map((p) => [p.name, p.crm.candidateId]),
    [[customer.name, customer.id]],
  );
  assert.equal(directoryRows.items.length, 3);
  record.directory = directoryRows.items.map((p) => ({ key: p.key, name: p.name }));
  for (const page of pages) {
    await page.goto(`${origin}/app/g/${group.id}?view=contacts`);
    for (const name of [...finalNames, customer.name])
      await expect(view(page).getByRole("button", { name: `View ${name}`, exact: true })).toBeVisible();
    await expect(view(page).getByText(/Could not load candidate records/)).toHaveCount(0);
    await snap(page, "bound-crm");
    record.reopened.push({
      width: page.viewportSize().width,
      view: "bound role's candidate directory",
      names: [...finalNames, customer.name],
    });
  }
  const customerAfter = await boundRole.customerRoster();
  assert.deepEqual(customerAfter, boundRole.before);
  const humanMessages = await prisma.message.findMany({
    where: { threadId: scope.threadId, role: "user" },
    orderBy: { seq: "asc" },
    select: { id: true, seq: true, blocks: true },
  });
  assert.deepEqual(
    humanMessages.flatMap((m) => m.blocks),
    [{ kind: "text", text: recruiterWords }],
  );
  const recordedImports = await prisma.recruitingCrmImport.count({
    where: { occurrence: { roleId: scope.roleId } },
  });
  assert.equal(recordedImports, 0);
  record.customerCrm = {
    before: boundRole.before,
    after: customerAfter,
    customerServiceCatalog: crmService.assertReadOnly(),
    productCoordinatorAssignment: boundRole.assignment,
    customerServiceAllowsWrites: false,
    recruiterMessages: humanMessages,
    recordedImports,
  };
  const { group: other, roster: otherRoster } = await boundRole.openOther();
  const otherDirectory = await rpc("recruiting/roleCandidates", {
    groupId: other.id,
    threadId: other.threadId,
    limit: 10,
  });
  assert.equal(otherDirectory.crmStatus, "ok");
  assert.deepEqual(
    otherDirectory.items.map((p) => [p.name, p.crm?.candidateId]),
    otherRoster.people.map((p) => [p.name, p.id]),
  );
  record.customerCrm.other = otherRoster;
  await desktop.goto(`${origin}/app/g/${other.id}?view=contacts`);
  await expect(
    view(desktop).getByRole("button", { name: `View ${otherRoster.people[0].name}`, exact: true }),
  ).toBeVisible();
  for (const name of [...finalNames, customer.name])
    await expect(view(desktop).getByRole("button", { name: `View ${name}`, exact: true })).toHaveCount(0);
  await snap(desktop, "other-role-crm");
  await desktop.goto(`${origin}/app/g/${other.id}?view=results`);
  await expect(
    view(desktop).getByRole("button", { name: `View ${otherRoster.people[0].name}`, exact: true }),
  ).toBeVisible();
  for (const name of finalNames)
    await expect(view(desktop).getByRole("button", { name: `View ${name}`, exact: true })).toHaveCount(0);
  await desktop.goto(`${origin}/app/g/${group.id}?view=results`);
  await showFinal(desktop);
  record.assistantMessages = await prisma.message.count({
    where: { threadId: scope.threadId, role: { in: ["bot", "assistant"] } },
  });
  assert.equal(record.assistantMessages, 0);
  crmService.assertReadOnly();
  assert.deepEqual(
    record.progress.map((s) => s.observed),
    [2, 3],
    "Each native source event counts once across Last-Event-ID windows.",
  );
  for (const sample of record.progress)
    assert.ok(
      sample.browser.every((text) => text.includes(`Source updates received: ${sample.expected}`)),
      "Each recruiter surface must display the readable source count.",
    );
}
