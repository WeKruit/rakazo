import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join } from "node:path";
import { routineWakeupJob } from "../../../packages/adapter-kit/src/background-jobs.ts";

import { startModelEmulator } from "../../../packages/testkit/src/model-emulator.ts";

const hash = (text) => createHash("sha256").update(text).digest("hex");

async function ordinaryAccount(app, origin) {
  const email = `m6-${randomUUID()}@example.test`;
  const signup = await app.app.request("/api/auth/sign-up/email", {
    method: "POST",
    headers: { origin, "content-type": "application/json" },
    body: JSON.stringify({ email, name: "Synthetic Recruiter", password: randomUUID() }),
  });
  assert.ok(signup.ok);
  const cookie = signup.headers
    .getSetCookie()
    .map((v) => v.split(";")[0])
    .join("; ");
  const request = async (method, json = {}, workspace) => {
    const res = await app.app.request(`/rpc/${method}`, {
      method: "POST",
      headers: {
        cookie,
        origin,
        "content-type": "application/json",
        ...(workspace ? { "x-rakazo-space-id": workspace } : {}),
      },
      body: JSON.stringify({ json }),
    });
    const body = await res.json();
    return { ok: res.ok && !body.error, status: res.status, value: body.json };
  };
  const rpc = async (method, data) => {
    const res = await request(method, data);
    assert.ok(res.ok, `${method} HTTP ${res.status}: ${JSON.stringify(res.value)}`);
    return res.value;
  };
  const me = await rpc("me");
  assert.equal(me.isDeploymentOwner, false);
  await rpc("bootstrap");
  const home = await rpc("onboarding/ensureRecruiting");
  const global = await app.prisma.chatGroup.findFirstOrThrow({
    where: { userId: me.userId, spaceId: me.spaceId, id: { startsWith: "recruiting-global-" } },
    include: { thread: true },
  });
  const createRole = async (title) => {
    const group = await rpc("groups/duplicate", { groupId: home.groupId });
    const text = `Start recruiting for the ${title} role.`;
    const artifact = await rpc("artifacts/create", {
      groupId: group.id,
      name: "intake.txt",
      mimeType: "text/plain",
      contentBase64: Buffer.from(text).toString("base64"),
    });
    const { role } = await rpc("recruiting/createRole", {
      sourceThreadId: group.threadId,
      expectedRevision: 0,
      title,
      criteria: [],
      preferences: [],
      definitionQuestions: [],
      sourceRefs: [
        {
          id: "brief",
          kind: "original_material",
          anchor: {
            kind: "artifact",
            artifact: { artifactId: artifact.id, sha256: hash(text) },
            locator: "text",
          },
          readState: "read",
          readAt: new Date().toISOString(),
          quote: text,
        },
      ],
    });
    return {
      roleId: role.id,
      threadId: group.threadId,
      groupId: group.id,
      botId: home.botId,
      title,
    };
  };
  return {
    me,
    rpc,
    request,
    createRole,
    cookie,
    global: { threadId: global.thread.id, groupId: global.id },
  };
}

async function skillEditor(origin, cookie) {
  const { chromium, expect } = createRequire(
    new URL("../../../packages/testkit/package.json", import.meta.url),
  )("@playwright/test");
  const browser = await chromium.launch({
    headless: true,
    args: ["--disable-background-networking"],
  });
  const context = await browser.newContext({
    ignoreHTTPSErrors: true,
    locale: "en-US",
    viewport: { width: 1400, height: 900 },
  });
  await context.addCookies(
    cookie.split("; ").map((part) => {
      const i = part.indexOf("=");
      return {
        name: part.slice(0, i),
        value: part.slice(i + 1),
        url: origin,
        httpOnly: true,
        secure: true,
      };
    }),
  );
  await context.route("**/*", (r) =>
    new URL(r.request().url()).origin === origin ? r.continue() : r.abort(),
  );
  const page = await context.newPage();
  page.setDefaultTimeout(15_000);
  const settings = page.getByTestId("user-settings");
  async function open() {
    await page.goto(`${origin}/app`);
    await page.getByTestId("user-menu-trigger").click();
    await page.getByRole("button", { name: "Settings", exact: true }).click();
    await settings.getByTestId("settings-nav-skills").click();
  }
  return {
    page,
    browser,
    open,
    async create(skill, role) {
      await open();
      await settings.getByRole("button", { name: "New skill", exact: true }).click();
      await settings
        .locator("textarea")
        .fill(`---\nname: ${skill.name}\ndescription: ${skill.description}\n---\n\n${skill.body}`);
      await settings.getByRole("radio", { name: "Selected roles" }).check();
      await settings.getByRole("checkbox", { name: role.title, exact: true }).check();
      await expect(settings.getByRole("checkbox", { name: "Enabled" })).toBeChecked();
      await settings.getByRole("button", { name: "Save", exact: true }).click();
      await expect(settings.getByRole("button", { name: new RegExp(skill.name) })).toBeVisible();
    },
    async slash(name, role, allowed) {
      const tab = await context.newPage();
      try {
        await tab.goto(`${origin}/app/g/${role.groupId}?view=conversation`);
        const catalog = tab.waitForResponse(
          (res) =>
            res.url().endsWith("/rpc/agentSkills/list") &&
            res.request().postDataJSON()?.json?.threadId === role.threadId,
        );
        await tab.getByTestId("composer-bar").locator("textarea").fill(`/${name}`);
        const listing = (await (await catalog).json()).json;
        assert.equal(
          listing.some((s) => s.name === name),
          allowed,
          "browser scoped catalog payload",
        );
        const option = tab.getByRole("button", { name: `Skill ${name} · Personal`, exact: true });
        if (allowed) {
          await option.click();
          await expect(tab.getByTestId("skill-chip")).toHaveText(`${name} · Personal`);
        } else {
          await expect(option).toHaveCount(0);
        }
      } finally {
        await tab.close();
      }
    },
    async remove(name) {
      if (!(await settings.isVisible())) await open();
      await settings.getByRole("button", { name: new RegExp(name) }).click();
      await settings.getByRole("button", { name: "Delete", exact: true }).click();
      await settings.getByRole("button", { name: "Confirm delete", exact: true }).click();
      await expect(settings.getByRole("button", { name: new RegExp(name) })).toHaveCount(0);
    },
  };
}

export function createPersonalSkillProbe() {
  const slug = `m6-intake-${randomUUID().slice(0, 8)}`;
  const markers = [randomUUID(), randomUUID(), randomUUID()];
  const body = (i) => `Add the agreed internal heading ${markers[i]} to the intake summary.`;
  const definition = {
    name: slug,
    description: "Use my internal cohort review format.",
    body: body(0),
  };
  let active, skill;
  const evidence = {
    automation:
      "real product RPC, Graphile worker, recruiting Claude SDK and standard Pi runtime with scripted loopback providers",
    externallyBillableCalls: 0,
    observations: [],
    passed: false,
  };
  const ack = "Scoped skill receipt ";
  function modelBlock(req) {
    const messages = req.messages ?? [];
    const content = (m) => JSON.stringify(m.content);
    const current = active;
    if (!current || !messages.some((m) => content(m).includes(current.token)))
      return { type: "text", text: "Ready." };
    const boundary = messages.findLastIndex(
      (m) => m.role === "assistant" && content(m).includes(ack),
    );
    const fresh = messages.slice(boundary + 1);
    const text = JSON.stringify([req.system, fresh]); // Earlier SDK turns may legitimately contain the old skill.
    current.newMarkers = markers.filter((m) => text.includes(m)).map((m) => hash(m));
    const history = JSON.stringify(messages.slice(0, boundary + 1));
    current.historicalMarkers = markers.filter((m) => history.includes(m)).map(hash);
    if (current.tool && !current.requested) {
      current.requested = true;
      const id = `toolu_${randomUUID()}`;
      current.callId = id;
      return {
        type: "tool_use",
        id,
        name:
          current.tool === "native"
            ? "Skill"
            : current.tool === "manage"
              ? "mcp__recruiting__recruiting_personal_skills"
              : "mcp__recruiting__read_file",
        input:
          current.management ??
          (current.tool === "native"
            ? { skill: `kruit-recruiting:personal-${hash(skill.id).slice(0, 24)}` }
            : { path: `skills/personal/${skill.id}/${skill.revision}/SKILL.md` }),
      };
    }
    if (current.callId) {
      const result = fresh
        .flatMap((m) => (Array.isArray(m.content) ? m.content : []))
        .find((b) => b.type === "tool_result" && b.tool_use_id === current.callId);
      if (result)
        current.receipt = {
          isError: !!result.is_error,
          ...(current.management?.operation === "list"
            ? { listed: JSON.stringify(result.content).includes(slug) }
            : {}),
          hash: hash(JSON.stringify(result.content)),
          markers: markers.filter((m) => JSON.stringify(result.content).includes(m)).map(hash),
        };
    }
    current.seen = true;
    return { type: "text", text: ack + current.token };
  }
  async function verify({ app, origin, browser, until, prisma, rpc: operatorRpc }) {
    const account = await ordinaryAccount(app, origin);
    const second = await ordinaryAccount(app, origin);
    const one = await account.createRole("Operations Analyst");
    const two = await account.createRole("Data Analyst");
    const other = await second.createRole("Operations Analyst");
    assert.notEqual(one.roleId, two.roleId);
    assert.notEqual(one.threadId, two.threadId);
    assert.notEqual(account.me.spaceId, second.me.spaceId);
    const editor = browser ? await skillEditor(origin, account.cookie) : undefined;
    const output = process.env.M6_EVIDENCE_DIR;
    if (output) await mkdir(output, { recursive: true });
    const setReport = async () => {
      if (output)
        await writeFile(join(output, "report.json"), `${JSON.stringify(evidence, null, 2)}\n`);
    };
    async function check(label, who, role, expected, opts = {}) {
      const token = randomUUID();
      active = { token, tool: opts.tool };
      active.management = opts.management;
      const text =
        (opts.routine ? `Use @${slug} for this task. ` : opts.slash ? `/${slug}\n` : "") +
        (opts.management?.sourceQuote ?? "Read the current intake reference.") +
        " " +
        token;
      if (opts.routine) {
        const routine = await who.rpc("routines/create", {
          botId: opts.routine,
          ...(role.groupId ? { threadId: role.threadId } : {}),
          name: "Internal summary",
          prompt: text,
          active: true,
          crons: ["0 19 * * 1"],
          timezone: "UTC",
        });
        await opts.beforeFire?.();
        // Only the synthetic test clock is advanced. Graphile performs the normal execution-time read.
        const due = new Date(Date.now() - 1000);
        await prisma.routine.update({ where: { id: routine.id }, data: { nextRunAt: due } });
        await app.jobs.enqueue(routineWakeupJob(routine.id, due));
      } else {
        await who.rpc("threads/send", { groupId: role.groupId, addressing: "coordinator", text });
      }
      const turn = await until(label, async () => {
        const accepted = await prisma.sessionInput.findFirst({
          where: {
            session: { threadId: role.threadId },
            trigger: opts.routine ? "routine" : "user",
            payload: { path: ["text"], equals: text },
            deliveredAt: { not: null },
          },
        });
        if (!accepted) return false;
        const run = await prisma.run.findUniqueOrThrow({ where: { id: accepted.operationId } });
        if (run.status === "failed") throw Error(`${label}: ${run.error}`);
        return run.status === "completed" && run;
      });
      if (role.botId) assert.equal(turn.botId, role.botId, label);
      const observed = {
        botId: turn.botId,
        label,
        threadId: role.threadId,
        runtime: opts.runtime ?? "Claude SDK",
        runId: turn.id,
        sessionId: (
          await prisma.conversationSession.findUniqueOrThrow({
            where: {
              threadId_botId: { threadId: role.threadId, botId: turn.botId },
            },
          })
        ).id,
        newMarkers: active.newMarkers ?? [],
        historicalMarkers: active.historicalMarkers ?? [],
        ...(active.receipt ? { receipt: active.receipt } : {}),
        observed: !!active.seen,
      };
      evidence.observations.push(observed);
      await setReport();
      assert.ok(observed.observed, `${label} did not reach the local SDK model`);
      const wanted = expected === null ? [] : [hash(markers[expected])];
      assert.deepEqual(observed.newMarkers, wanted, `${label} new SDK input`);
      if (opts.tool) {
        assert.ok(active.receipt, `${label} native tool receipt missing`);
        if (opts.tool === "file" || expected === null)
          assert.deepEqual(active.receipt.markers, wanted, `${label} returned body`);
        if (opts.management?.operation === "list")
          assert.equal(active.receipt.listed, opts.listed, label);
        // Claude SDK emits the native Skill content in a separate user block after its launch receipt.
        if (expected !== null || opts.tool === "manage")
          assert.equal(active.receipt.isError, false, `${label} tool failed`);
      }
      return observed.sessionId;
    }
    try {
      const initialSession = await check("open role before skill exists", account, one, null);
      if (editor) await editor.create(definition, one);
      else
        await account.rpc("agentSkills/create", {
          ...definition,
          roleScope: { kind: "selected", roleIds: [one.roleId] },
        });
      skill = await account.rpc("agentSkills/get", { name: slug });
      assert.equal(skill.enabled, true);
      assert.deepEqual(skill.roleScope, { kind: "selected", roleIds: [one.roleId] });
      if (editor) {
        await editor.slash(slug, one, true);
        await editor.slash(slug, two, false);
      }
      if (editor && output)
        await editor.page.screenshot({ path: join(output, "selected-role.png") });
      const foreignScope = await account.request("agentSkills/update", {
        skillId: skill.id,
        expectedRevision: skill.revision,
        roleScope: { kind: "selected", roleIds: [other.roleId] },
      });
      assert.ok(!foreignScope.ok && [403, 404].includes(foreignScope.status));
      const update = async (fields) => {
        skill = await account.rpc("agentSkills/update", {
          skillId: skill.id,
          expectedRevision: skill.revision,
          ...fields,
        });
      };
      const catalog = async (who, where, expected) => {
        const list = await who.rpc("agentSkills/list", { threadId: where.threadId });
        assert.equal(
          list.some((s) => s.name === slug),
          expected,
          "scoped skill directory",
        );
      };
      await catalog(account, one, true);
      await catalog(account, two, false);
      await catalog(account, account.global, false);
      await catalog(second, other, false);
      for (const method of ["get", "update", "remove"]) {
        const result = await second.request(`agentSkills/${method}`, {
          skillId: skill.id,
          ...(method === "update" ? { enabled: false } : {}),
        });
        assert.ok(
          !result.ok && [403, 404].includes(result.status),
          `foreign ${method} ${result.status}`,
        );
      }
      assert.equal(
        initialSession,
        await check("existing selected role slash", account, one, 0, { slash: true }),
      );
      await check("excluded role slash", account, two, null, { slash: true });
      await check("other recruiter private role slash", second, other, null, { slash: true });
      await check("Kruit receives original request only", account, account.global, null, {
        slash: true,
      });
      const management = {
        operation: "list",
        sourceQuote: "List my personal skills.",
      };
      await check(
        "Kruit manages selected skills without loading bodies",
        account,
        account.global,
        null,
        {
          tool: "manage",
          management,
          listed: true,
        },
      );
      await check("excluded role cannot list selected skill", account, two, null, {
        tool: "manage",
        management,
        listed: false,
      });
      await check("other recruiter cannot list selected skill", second, second.global, null, {
        tool: "manage",
        management,
        listed: false,
      });
      await update({ body: body(1) });
      const stale = await account.request("agentSkills/update", {
        skillId: skill.id,
        expectedRevision: 1,
        enabled: false,
      });
      assert.equal(stale.status, 409);
      assert.equal(
        initialSession,
        await check("same open session reads edited native skill", account, one, 1, {
          tool: "native",
        }),
      );
      await update({ roleScope: { kind: "all" } });
      await catalog(account, account.global, false);
      await check(
        "Kruit routes account-wide slash without the body",
        account,
        account.global,
        null,
        { slash: true },
      );
      await check("other recruiter cannot read account-wide skill", second, other, null, {
        tool: "file",
      });
      await check("previously excluded role explicitly reads file", account, two, 1, {
        tool: "file",
      });
      const future = await account.createRole("Future Operations");
      await catalog(account, future, true);
      await check("future role sees current version", account, future, 1, { slash: true });
      await update({ roleScope: { kind: "selected", roleIds: [two.roleId] } });
      await catalog(account, one, false);
      assert.equal(
        initialSession,
        await check("old selected role loses access to native skill", account, one, null, {
          tool: "native",
        }),
      );
      await check("previously scheduled role @Name after disabling", account, two, null, {
        routine: two.botId,
        beforeFire: () => update({ enabled: false }),
      });
      await catalog(account, two, false);
      await check("disabled slash", account, two, null, { slash: true });
      await check("disabled explicit file", account, two, null, { tool: "file" });
      const previous = await account.rpc("agentSkills/get", { skillId: skill.id, revision: 1 });
      assert.ok(previous.content.includes(body(0)));
      const oldRevision = skill.revision;
      await update({ restoreRevision: 1 });
      assert.ok(skill.revision > oldRevision && skill.content.includes(body(0)));
      assert.deepEqual(skill.roleScope, { kind: "selected", roleIds: [two.roleId] });
      assert.equal(skill.enabled, false);
      await catalog(account, two, false);
      await update({ enabled: true });
      await check("re-enabled explicitly restored version", account, two, 0, { slash: true });
      const chatName = `m6-chat-${randomUUID().slice(0, 8)}`;
      const quote =
        "Save my personal brief-checking skill for this role. Ask for the project date before closing intake.";
      const publication = {
        operation: "publish",
        sourceQuote: quote,
        name: chatName,
        description: "Verify project dates in my intake briefs.",
        procedureSource: "currentRequest",
        procedureQuote: "Ask for the project date before closing intake.",
        roleScope: { kind: "selected", roleIds: [two.roleId] },
      };
      await check(
        "role lead publishes requested procedure from recruiter chat",
        account,
        two,
        null,
        { tool: "manage", management: publication },
      );
      const created = await account.rpc("agentSkills/get", { name: chatName });
      assert.ok(created.content.includes(publication.procedureQuote));
      assert.deepEqual(created.roleScope, publication.roleScope);
      evidence.chatPublication = {
        name: created.name,
        revision: created.revision,
        roleId: two.roleId,
      };
      // Recruiting provisions roles in private spaces. The second recruiter can also join the
      // first space as a member; this checks the authenticated same-space tools independently.
      const workspace = account.me.spaceId;
      const space = await prisma.space.findUniqueOrThrow({ where: { id: workspace } });
      await prisma.member.create({
        data: {
          id: randomUUID(),
          organizationId: space.organizationId,
          userId: second.me.userId,
          role: "member",
          createdAt: new Date(),
        },
      });
      const shared = await second.request("me", {}, workspace);
      assert.equal(shared.value.spaceId, workspace);
      assert.equal(shared.value.userId, second.me.userId);
      const visible = await second.request("agentSkills/list", {}, workspace);
      assert.ok(visible.ok && !visible.value.some((s) => s.name === slug));
      for (const [method, input] of [
        ["get", { skillId: skill.id }],
        ["get", { skillId: skill.id, revision: 1 }],
        ["update", { skillId: skill.id, enabled: false }],
        ["remove", { skillId: skill.id }],
        ["list", { threadId: two.threadId }],
      ]) {
        const denied = await second.request(`agentSkills/${method}`, input, workspace);
        assert.ok(
          !denied.ok && [403, 404].includes(denied.status),
          `same workspace ${method} ${denied.status}`,
        );
      }
      if (editor) await editor.remove(slug);
      else await account.rpc("agentSkills/remove", { skillId: skill.id });
      await catalog(account, two, false);
      await check("deleted slash in prior session", account, two, null, { slash: true });
      const gone = await account.request("agentSkills/get", { skillId: skill.id });
      assert.ok(!gone.ok && [403, 404].includes(gone.status));
      evidence.accounts = {
        ordinary: 2,
        privateRoleWorkspaces: 2,
        sameWorkspaceMemberChecks: true,
      };
      evidence.browserCreateAndDelete = !!editor;
      const protocol = await startModelEmulator({
        apiKey: "local-only-m6",
        introReply: "Ready.",
        steps: [
          {
            expect(request) {
              assert.ok(
                request.messages.some((m) => JSON.stringify(m.content).includes(active.token)),
              );
            },
            response: modelBlock,
          },
        ],
      });
      try {
        await operatorRpc("agentSkills/create", {
          ...definition,
          body: body(2),
          roleScope: { kind: "all" },
        });
        await operatorRpc("models/connect", protocol.connection);
        const bot = await operatorRpc("bots/create", {
          name: "Team Notes",
          title: "",
          description: "",
          notifyOnFinish: true,
          computerMode: "team",
          modelProvider: protocol.model.provider,
          modelId: protocol.model.id,
        });
        const dm = await prisma.thread.findUniqueOrThrow({ where: { botId: bot.id } });
        await until("standard Pi bot introduction", () =>
          prisma.run.findFirst({
            where: { threadId: dm.id, trigger: "created", status: "completed" },
          }),
        );
        await check(
          "non-recruiting scheduled automation reads its account-wide personal skill",
          { rpc: operatorRpc },
          { threadId: dm.id },
          2,
          { routine: bot.id, runtime: "Pi" },
        );
        protocol.assertComplete();
      } finally {
        await protocol.close();
      }
      evidence.passed = true;
      console.log("PASS M6 PERSONAL SKILLS", JSON.stringify(evidence));
    } finally {
      await setReport();
      await editor?.browser.close();
    }
  }
  return { modelBlock, verify, prepare: async () => {} };
}
