import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { join } from "node:path";
import { createBackgroundJobHandlers } from "../../../packages/adapters/src/background-job-handlers.ts";
import { createJobReconciler } from "../../../packages/adapters/src/job-reconciler.ts";
import { typeSafeJudge } from "../../../packages/adapters/src/recruiting/judge/judge.ts";
import { GraphileJobWorkerHost } from "../../../packages/adapters/src/wakeup.ts";
import { recruitingLinkedinPersonKey } from "../../../packages/core/src/recruiting-playbook.ts";

const { Pool } = createRequire(new URL("../../../packages/adapters/package.json", import.meta.url))(
  "pg",
);
const { expect } = createRequire(
  new URL("../../../packages/testkit/package.json", import.meta.url),
)("@playwright/test");

const englishRequirement = "Can speak Spanish at professional working proficiency";
const spanishQuote = "Spanish — full professional speaking proficiency.";
const similarities =
  "Designed the Barcelona region's production service and attended engineering meetings.";
const name = "Alex Synthetic";

export function spokenLanguageScenario(recovery) {
  const requirement = recovery ? "能用西班牙语口头独立主持客户技术评审" : englishRequirement;
  const quote = recovery ? "我用西班牙语独立主持客户技术评审，并现场回答问题。" : spanishQuote;
  const basic = "我仅能用西班牙语完成旅行时的日常问候。";
  const longProfile = recovery
    ? Array.from(
        { length: 160 },
        (_, i) =>
          `第${i + 1}次现场交付记录：核对系统配置、整理故障工单、记录部署变更并复核上线后的测试结果。`,
      ).join("\n")
    : null;
  const entries = [
    {
      name,
      profile: recovery
        ? `${longProfile}\n${quote}`
        : `Field engineer. ${similarities} Languages: ${quote}`,
      suffix: "speaker",
      score: 89,
      fit: "Exa reported field engineering and Spanish proficiency.",
      check: { verdict: "confirmed", evidence: quote },
    },
    {
      name,
      profile: recovery
        ? `现场工程师，负责地区系统上线。\n${basic}`
        : `Staff engineer. ${similarities}`,
      suffix: "namesake",
      score: 95,
      fit: "Exa reported regional engineering work from the profile.",
      check: recovery ? { verdict: "possible", evidence: basic } : { verdict: "unknown" },
    },
  ];
  if (recovery) {
    assert.ok(entries[0].profile.indexOf(quote) > 6000);
    entries.push({
      name: "Morgan Synthetic",
      profile: null,
      suffix: "no-original",
      score: 91,
      fit: "Exa reported field systems work without providing the person's original text.",
      check: null,
    });
  }
  return {
    requirement,
    people: entries.map((p) => ({
      ...p,
      url: `https://www.linkedin.com/in/synthetic-language-${p.suffix}`,
    })),
  };
}

export function languageTerminal(id, { people }) {
  return {
    id,
    status: "completed",
    costDollars: { total: 0 },
    output: {
      structured: {
        people: people.map((p) => ({
          name: p.name,
          linkedin_url: p.url,
          match_tier: "Strong",
          match_score: p.score,
          fit_reasons: p.fit,
          source_profile_text: p.profile,
          hard_criteria: [
            {
              id: "language",
              verification_method: "spoken_language",
              status: "confirmed",
              evidence: p.fit,
              source_urls: [p.url],
            },
          ],
        })),
      },
      grounding: people.flatMap((p, i) =>
        (p.profile ? ["source_profile_text", "hard_criteria[0]"] : ["hard_criteria[0]"]).map(
          (field) => ({
            field: `structured.people[${i}].${field}`,
            citations: [{ url: p.url }],
          }),
        ),
      ),
    },
  };
}

export async function observeSpokenLanguage({
  prisma,
  jobs,
  events,
  artifacts,
  dbUrl,
  scope,
  source,
  providerId,
  pages,
  observations,
  directory,
  facts,
  collect,
  attempts,
  partial,
  recovery,
  scenario: { people, requirement: languageRequirement },
}) {
  const expectedCalls = 1 + Number(partial) + Number(recovery);
  const sourced = people.filter((p) => p.profile !== null);
  const confirmed = people[0];
  const evidence = {
    fixture: "Synthetic grounded Exa terminal and isolated HTTP language service",
    distinctProfiles: people.length,
    firstResponseOmitsOnePerson: partial && !recovery,
    initialServiceUnavailable: recovery,
    retryErrors: [],
    expectedRequest: source.id,
    serviceCalls: [],
    deliveries: [],
    started: [],
    reconciled: [],
    drawers: [],
  };
  const assessments = () =>
    prisma.recruitingAssessment.findMany({
      where: { roleId: scope.roleId },
      select: { candidateKey: true, exaEvidence: true },
    });
  const before = await assessments();
  assert.equal(before.length, people.length);
  for (const { exaEvidence } of before) {
    assert.equal(exaEvidence.requestId, source.id);
    assert.equal(exaEvidence.runId, providerId);
    const criterion = exaEvidence.hardCriteria[0];
    assert.equal(criterion.verificationMethod, "spoken_language");
    assert.equal(criterion.status, "confirmed");
    assert.equal(criterion.languageCheck, undefined);
  }
  const pre = await facts();
  assert.equal(pre.verifiedAwaitingPresentation, 0);
  assert.equal(pre.remaining, people.length);
  evidence.before = pre;
  for (const [i, page] of pages.entries()) {
    const main = page.getByRole("main");
    await expect(main.getByRole("button", { name: `View ${name}`, exact: true })).toHaveCount(2);
    await expect(main.getByText("More evidence needed", { exact: true })).toHaveCount(
      people.length,
    );
    await expect(
      main.locator("p").filter({ hasText: "0 shortlisted candidates" }),
    ).toBeVisible();
    await page.screenshot({
      path: join(directory, `language-pending-${observations[i].width}.png`),
    });
    observations[i].pendingReads = observations[i].candidateReads;
    observations[i].pendingFrames = observations[i].roleChangeFrames;
  }

  // Only the provider boundary is synthetic. Graphile claims the production reconciler's job.
  const service = createServer(async (req, res) => {
    try {
      assert.equal(req.method, "POST");
      assert.equal(req.url, "/language");
      assert.equal(req.headers.authorization, "Bearer local-language-fixture");
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const { requirement, rows } = JSON.parse(Buffer.concat(chunks));
      assert.equal(requirement, languageRequirement);
      const at = evidence.serviceCalls.length;
      if (recovery)
        await writeFile(
          join(directory, `language-http-request-${at + 1}.json`),
          JSON.stringify({ requirement, rows }, null, 2),
          { mode: 0o600 },
        );
      const missingOnly = partial && at === expectedCalls - 1;
      const expectedPeople = missingOnly ? [sourced[1]] : sourced;
      const ids = rows.map((row) => row.id);
      assert.deepEqual(
        [...ids].sort(),
        expectedPeople.map((p) => recruitingLinkedinPersonKey(p.url)).sort(),
      );
      const originals = rows.map((row) => {
        const person = sourced.find((p) => recruitingLinkedinPersonKey(p.url) === row.id);
        assert.equal(row.profile, person.profile);
        const passages = Object.values(row.passages);
        assert.ok(passages.length && passages.every((part) => row.profile.includes(part)));
        if (person.check.evidence)
          assert.ok(passages.some((part) => part.includes(person.check.evidence)));
        return {
          id: row.id,
          url: person.url,
          chars: row.profile.length,
          sha256: createHash("sha256").update(row.profile).digest("hex"),
          evidenceOffset: person.check.evidence ? row.profile.indexOf(person.check.evidence) : null,
        };
      });
      if (recovery && at === 0) {
        evidence.serviceCalls.push({
          requirement,
          rows: ids,
          originals,
          status: 503,
          verdicts: {},
        });
        res.writeHead(503).end();
        return;
      }
      if (missingOnly) {
        assert.equal((await facts()).verifiedAwaitingPresentation, 1);
        const completed = (await assessments()).find(
          (a) => a.candidateKey === recruitingLinkedinPersonKey(confirmed.url),
        );
        assert.deepEqual(completed.exaEvidence.hardCriteria[0].languageCheck, confirmed.check);
        evidence.recoveredConfirmedAtRetry = true;
      } else {
        assert.equal((await facts()).verifiedAwaitingPresentation, 0);
        assert.ok((await assessments()).every((a) => !a.exaEvidence.hardCriteria[0].languageCheck));
      }
      const verdicts = Object.fromEntries(
        expectedPeople
          .filter((p) => !partial || missingOnly || p === confirmed)
          .map((p) => [recruitingLinkedinPersonKey(p.url), p.check]),
      );
      evidence.serviceCalls.push({ requirement, rows: ids, originals, status: 200, verdicts });
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ verdicts }));
    } catch (error) {
      evidence.serviceFailure = String(error);
      res.writeHead(422).end();
    }
  });
  service.listen(0, "127.0.0.1");
  await once(service, "listening");
  const url = `http://127.0.0.1:${service.address().port}/language`;
  const pool = new Pool({ connectionString: dbUrl.href });
  const worker = new GraphileJobWorkerHost(pool, {
    concurrency: 2,
    noHandleSignals: true,
    pollInterval: 100,
  });
  const job = "recruiting_profile.project";
  const reconciler = createJobReconciler({
    prisma,
    jobs: {
      enqueue: async (scheduled) => {
        if (scheduled.name === job) evidence.reconciled.push(scheduled.payload);
        await jobs.enqueue(scheduled);
      },
    },
  });
  const pageRecord = await prisma.recruitingCandidatePage.findFirstOrThrow({
    where: { roleId: scope.roleId },
  });
  const payload = { pageEffectId: pageRecord.effectId };
  const bothStarted = Promise.withResolvers();
  const handlers = createBackgroundJobHandlers({
    prisma,
    events,
    artifacts,
    judge: { resolve: async () => typeSafeJudge("local-language-fixture", fetch, url) },
  });
  try {
    await reconciler.reconcileOnce();
    assert.deepEqual(evidence.reconciled, [payload]);
    // Inject an at-least-once delivery of the identical real job. Both Graphile consumers
    // enter together so that a fast first worker cannot turn this into a serial replay.
    await jobs.enqueue({
      name: job,
      payload,
      replaceKey: `fixture-concurrent-projection-${pageRecord.effectId}`,
    });
    await worker.start({
      [job]: async (payload, signal) => {
        evidence.started.push(payload);
        if (evidence.started.length === 2) bothStarted.resolve();
        const timeout = AbortSignal.timeout(10000);
        await Promise.race([
          bothStarted.promise,
          new Promise((_, reject) =>
            timeout.addEventListener(
              "abort",
              () => reject(new Error("Second Graphile worker did not claim the duplicated job.")),
              { once: true },
            ),
          ),
        ]);
        try {
          await handlers[job](payload, signal);
        } catch (error) {
          evidence.retryErrors.push(String(error));
          throw error;
        }
        evidence.deliveries.push(payload);
      },
    });
    await expect
      .poll(async () => (await facts()).verifiedAwaitingPresentation, {
        timeout: recovery ? 45000 : 15000,
      })
      .toBe(1);
    await expect
      .poll(
        async () =>
          (await assessments()).filter((a) => a.exaEvidence.hardCriteria[0].languageCheck).length,
        { timeout: recovery ? 45000 : 15000 },
      )
      .toBe(sourced.length);
    const after = await assessments();
    for (const p of people) {
      const finding = after.find(
        (a) => a.candidateKey === recruitingLinkedinPersonKey(p.url),
      )?.exaEvidence;
      assert.equal(finding.requestId, source.id);
      const check = finding.hardCriteria[0].languageCheck;
      assert.deepEqual(check, p.check ?? undefined);
    }
    evidence.requestCredits = await prisma.recruitingCandidate.findMany({
      where: { roleId: scope.roleId },
      select: { candidateKey: true, creditedRequestId: true },
    });
    for (const person of people) {
      const row = evidence.requestCredits.find(
        (r) => r.candidateKey === recruitingLinkedinPersonKey(person.url),
      );
      assert.equal(row.creditedRequestId, person === confirmed ? source.id : null);
    }
    evidence.after = await facts();
    assert.equal(evidence.after.remaining, people.length - 1);
    assert.equal(evidence.after.counted, 0);
    assert.equal(evidence.serviceCalls.length, expectedCalls);
    await Promise.all(
      pages.map(async (page, i) => {
        const main = page.getByRole("main"),
          state = observations[i];
        await expect(
          main.locator("p").filter({ hasText: "0 shortlisted candidates" }),
        ).toBeVisible();
        await expect(main.getByText("Meets requirements", { exact: true })).toBeVisible();
        await expect(main.getByText("More evidence needed", { exact: true })).toHaveCount(
          people.length - 1,
        );
        await expect.poll(() => state.candidateReads).toBeGreaterThan(state.pendingReads);
        await expect.poll(() => state.roleChangeFrames).toBeGreaterThan(state.pendingFrames);
        assert.equal(
          await page.evaluate(() => performance.getEntriesByType("navigation").length),
          1,
        );
        await page.screenshot({ path: join(directory, `language-final-${state.width}.png`) });
      }),
    );
    // The names are deliberately identical. Check the actual personal URL and grade in each clicked drawer.
    for (const page of recovery ? pages : [pages[0]]) {
      const width = page.viewportSize().width;
      const opened = [];
      for (const [displayName, namesakes] of Map.groupBy(people, (p) => p.name)) {
        const rows = page.getByRole("main").getByRole("button", { name: `View ${displayName}`, exact: true });
        await expect(rows).toHaveCount(namesakes.length);
        for (let i = 0; i < namesakes.length; i++) {
          await rows.nth(i).click();
          const panel = page.getByTestId("recruiting-detail-panel");
          await expect(
            panel.getByRole("heading", { name: displayName, exact: true }),
          ).toBeVisible();
          const links = await panel.locator("a[href]").evaluateAll((els) => els.map((a) => a.href));
          const person = namesakes.find((p) =>
            links.some((href) => href.replace(/\/$/, "") === p.url),
          );
          assert.ok(person, "Drawer must identify exactly which namesake is open");
          const state = person === confirmed ? "Meets requirements" : "More evidence needed";
          await expect(panel.getByText(state, { exact: true })).toBeVisible();
          await expect(panel.getByText(person.fit, { exact: true }).first()).toBeVisible();
          await expect(panel).toContainText(String(person.score));
          const criterion = panel.getByRole("button").filter({ hasText: languageRequirement });
          await expect(criterion).toHaveCount(1);
          if ((await criterion.getAttribute("aria-expanded")) !== "true") await criterion.click();
          const finding = criterion.locator("..");
          const findingSources = await finding
            .locator("a[href]")
            .evaluateAll((links) => links.map((link) => link.href));
          assert.deepEqual([...new Set(findingSources)], [person.url]);
          const reason = `The language requirement “${languageRequirement}” still needs confirmation from this person's profile.`;
          const excerpt = person.check?.evidence ?? null;
          if (excerpt) {
            const citedText = finding.getByRole("blockquote");
            await expect(citedText).toHaveText(excerpt);
            await expect(citedText).toBeVisible();
          } else await expect(finding.locator("blockquote")).toHaveCount(0);
          if (person !== confirmed)
            await expect(finding.getByText(reason, { exact: true })).toBeVisible();
          await finding.scrollIntoViewIfNeeded();
          opened.push(person.url);
          evidence.drawers.push({
            width,
            url: person.url,
            score: person.score,
            state,
            originalReason: person.fit,
            nativeFindingSource: findingSources[0],
            displayedLanguageEvidence: excerpt,
            pendingReason: person === confirmed ? null : reason,
          });
          await page.screenshot({
            path: join(
              directory,
              recovery ? `drawer-${person.suffix}-${width}.png` : `drawer-${person.suffix}.png`,
            ),
          });
          await panel.getByRole("button", { name: /close/i }).first().click();
        }
      }
      assert.deepEqual(opened.sort(), people.map((p) => p.url).sort());
    }
    await expect.poll(() => evidence.deliveries.length).toBe(2);
    assert.equal(evidence.started.length, expectedCalls + 1);
    assert.ok(evidence.started.every((p) => p.pageEffectId === payload.pageEffectId));
    assert.equal(evidence.retryErrors.length, expectedCalls - 1);
    if (partial) assert.ok(evidence.recoveredConfirmedAtRetry);
    assert.deepEqual(evidence.deliveries, [payload, payload]);
    await handlers[job](evidence.deliveries[0], new AbortController().signal);
    await collect();
    await reconciler.reconcileOnce();
    assert.equal(evidence.serviceCalls.length, expectedCalls);
    assert.equal(
      await prisma.recruitingCandidateOccurrence.count({ where: { roleId: scope.roleId } }),
      people.length,
    );
    assert.equal(
      await prisma.recruitingCandidatePage.count({ where: { roleId: scope.roleId } }),
      1,
    );
    assert.equal((await facts()).verifiedAwaitingPresentation, 1);
    assert.equal(attempts.filter((m) => m === "POST").length, 1);
    const savedPage = await prisma.recruitingCandidatePage.findUniqueOrThrow({
      where: { effectId: payload.pageEffectId },
    });
    assert.equal(savedPage.artifactHash, pageRecord.artifactHash);
    assert.equal(savedPage.artifactId, pageRecord.artifactId);
    evidence.replay = {
      artifactSha256: savedPage.artifactHash,
      pages: 1,
      people: people.length,
      verified: 1,
      additionalProviderCreates: 0,
      additionalLanguageChecks: 0,
    };
    return evidence;
  } finally {
    await writeFile(
      join(directory, "language-worker-evidence.json"),
      JSON.stringify(evidence, null, 2),
      { mode: 0o600 },
    );
    await worker.stop();
    await reconciler.stop();
    await pool.end();
    await new Promise((resolve) => service.close(resolve));
  }
}
