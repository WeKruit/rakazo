import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { MessageBlock } from "@rakazo/contracts";
import { exaAssessments, parseCsv } from "@rakazo/core";
import {
  approveRecruitingCalibrationRound,
  createDb,
  createRecruitingRole,
  createThreadMessageInTransaction,
  saveExaAssessment,
} from "@rakazo/db";
import { expect, it } from "vitest";
import { createSendConfirmation } from "../../../packages/adapters/src/agent-session/tools/confirmation.js";
import type { ToolCall } from "../../../packages/adapters/src/agent-session/tools/contract.js";
import { createEffectLedger } from "../../../packages/adapters/src/agent-session/tools/effects.js";
import { researchTool } from "../../../packages/adapters/src/agent-session/tools/recruiting/research.js";
import { readActorArtifact } from "../../../packages/adapters/src/artifact-read.js";
import { LocalArtifactStore } from "../../../packages/adapters/src/artifacts.js";
import { getSpaceArtifact } from "./artifacts.js";

it.skipIf(process.env.VERIFY_DATABASE !== "1" || !process.env.DATABASE_URL)(
  "publishes each numbered roster with its own downloadable evidence CSV and reuses it on replay",
  async () => {
    const db = createDb(process.env.DATABASE_URL!);
    const prisma = db.prisma;
    const id = "round-csv-" + randomUUID();
    const account = { spaceId: id, userId: id };
    const actor = {
      ...account,
      email: id + "@example.test",
      isDeploymentOwner: false,
    };
    const dir = await mkdtemp(join(tmpdir(), "round-csv-"));
    const artifacts = new LocalArtifactStore(dir);
    try {
      await prisma.user.create({
        data: { id, name: "Recruiter", email: actor.email },
      });
      await prisma.organization.create({
        data: { id, name: id, slug: id, createdAt: new Date() },
      });
      await prisma.space.create({ data: { id, name: id, organizationId: id } });
      const bot = await prisma.bot.create({
        data: { ...account, name: "Sourcer", color: "blue" },
      });
      const group = await prisma.chatGroup.create({
        data: {
          ...account,
          name: "Calibration",
          members: { create: { botId: bot.id } },
        },
      });
      const thread = await prisma.thread.create({
        data: { ...account, groupId: group.id },
      });
      const original = await prisma.$transaction((tx) =>
        createThreadMessageInTransaction(tx, {
          threadId: thread.id,
          role: "user",
          blocks: [
            {
              kind: "text",
              text: "Show ten designers. Portfolio work is required.",
            },
          ],
        }),
      );
      const run = await prisma.run.create({
        data: {
          ...account,
          threadId: thread.id,
          botId: bot.id,
          status: "running",
          trigger: "user",
          sourceMessageId: original.id,
        },
      });
      const source = {
        id: "jd",
        kind: "original_material" as const,
        anchor: {
          kind: "message" as const,
          messageId: original.id,
          locator: "text:0",
        },
        readState: "read" as const,
        readAt: new Date().toISOString(),
      };
      const title = 'Designer, "Research"';
      const statement = "Previously designed a portfolio";
      const { role } = await createRecruitingRole(prisma, actor, {
        sourceThreadId: thread.id,
        title,
        expectedRevision: 0,
        sourceRefs: [source],
        preferences: [],
        definitionQuestions: [],
        criteria: [
          {
            id: "portfolio",
            priority: "hard",
            verificationMethod: "profile",
            expression: { kind: "atom", id: "portfolio-atom", statement },
            sourceRefs: [source],
            definitionQuestions: [],
          },
        ],
      });
      await prisma.thread.update({
        where: { id: thread.id },
        data: { activeRecruitingRoleId: role.id },
      });
      const artifact = await prisma.artifact.create({
        data: {
          ...account,
          name: "source.json",
          mimeType: "application/json",
          size: 2,
          hash: "a".repeat(64),
          storageKey: id,
        },
      });
      const page = await prisma.externalEffect.create({
        data: {
          spaceId: id,
          runId: run.id,
          idempotencyKey: id,
          kind: "recruiting_research",
          status: "completed",
          request: { operation: "save_search", expectedRoleRevision: 1 },
        },
      });
      const revision = await prisma.recruitingRole.findUniqueOrThrow({
        where: { id: role.id },
      });
      await prisma.recruitingCandidatePage.create({
        data: {
          roleId: role.id,
          roleRevisionId: revision.currentRevisionId,
          artifactId: artifact.id,
          artifactHash: artifact.hash,
          effectId: page.id,
          rowCount: 11,
          observedAt: new Date(),
        },
      });
      const exa = await prisma.mcpServer.create({
        data: {
          spaceId: id,
          userId: run.userId,
          slug: "people-search",
          name: "People search",
          transport: "streamable_http",
          endpoint: "https://mcp.exa.ai/mcp?tools=web_search_exa,web_search_advanced_exa",
        },
      });
      const people = Array.from({ length: 11 }, (_, i) => ({
        name: "Person " + i + ', "A"',
        key: "linkedin:/in/person-" + i,
        profile: "https://www.linkedin.com/in/person-" + i,
        source: "https://profiles.example.test/" + i,
        cv: i === 2 ? "https://cv.example.test/a.pdf" : null,
        reason: "Led design research " + i,
        title: "Current title " + i,
      }));
      const binding = {
        roleId: role.id,
        requirementsRevision: 1,
        requestId: null,
        creationKey: "test",
        runId: "agent_run_csv",
        createdAt: new Date().toISOString(),
        candidateKeys: [],
        hardCriteria: [
          {
            id: "portfolio",
            statement,
            verificationMethod: "profile" as const,
          },
        ],
      };
      const searchResult = {
        id: binding.runId,
        status: "completed",
        output: {
          structured: {
            people: people.map((p, i) => ({
              name: p.name,
              linkedin_url: p.profile,
              hard_criteria: [
                {
                  id: "portfolio",
                  evidence: `Evidence for person ${i}`,
                  status: "confirmed",
                },
              ],
            })),
          },
          grounding: people.map((p, i) => ({
            field: `structured.people[${i}]${i === 0 ? "" : i === 9 ? ".name" : ".hard_criteria[0]"}`,
            citations: [{ url: p.source }],
          })),
        },
      };
      const provider = await prisma.externalEffect.create({
        data: {
          spaceId: id,
          runId: run.id,
          kind: "mcp__people-search__agent_run",
          status: "completed",
          idempotencyKey: id + "-source",
          request: [
            "__rakazoCatalogTool",
            "direct",
            {
              route: {
                connectorId: "mcp",
                toolName: "agent_run",
                resourceId: exa.id,
                resourceRevision: exa.revision,
              },
              args: { runId: "agent_run_csv" },
            },
          ],
          result: {
            recruitingSearchBinding: binding,
            content: [{ type: "text", text: JSON.stringify(searchResult) }],
          },
        },
      });
      const assessments = exaAssessments(searchResult, binding, provider.id);
      for (const [i, p] of people.entries()) {
        await prisma.recruitingCandidate.create({
          data: { roleId: role.id, candidateKey: p.key, grade: "A" },
        });
        await prisma.recruitingCandidateOccurrence.create({
          data: {
            pageId: page.id,
            rowIndex: i,
            roleId: role.id,
            candidateKey: p.key,
            name: p.name,
            title: p.title,
            linkedinUrl: p.profile,
            resumeUrl: p.cv,
            company: i === 2 ? "=formula" : "Company",
            reason: p.reason,
            profileSourceEffectId: provider.id,
            // Person 9's finding has no linked source; a Partial grade keeps them pending (P5).
            matchFields: { match_tier: i === 9 ? "Partial" : "Strong", match_score: 90 },
            evidenceUrls: [p.source],
            issues: [],
          },
        });
        await saveExaAssessment(
          prisma,
          role.id,
          p.key,
          1,
          assessments.get(p.key)!,
        );
      }
      // A subsequent search may revisit an already-saved person without repeating their profile.
      const later = await prisma.externalEffect.create({
        data: {
          spaceId: id,
          runId: run.id,
          idempotencyKey: id + "-later",
          kind: "recruiting_research",
          status: "completed",
          request: {},
        },
      });
      await prisma.recruitingCandidatePage.create({
        data: {
          roleId: role.id,
          roleRevisionId: revision.currentRevisionId,
          artifactId: artifact.id,
          artifactHash: artifact.hash,
          effectId: later.id,
          rowCount: 1,
          observedAt: new Date(),
        },
      });
      await prisma.recruitingCandidateOccurrence.create({
        data: {
          pageId: later.id,
          rowIndex: 0,
          roleId: role.id,
          candidateKey: people[2]!.key,
          issues: [],
        },
      });
      const selected = people.slice(0, 10).reverse();
      const deps = {
        prisma,
        artifacts,
        events: {
          notify: async () => {},
          append: async () => {
            throw new Error("Unexpected additional event");
          },
          publishTransient: async () => {},
        },
      };
      const effects = createEffectLedger(prisma);
      const call: ToolCall = {
        scope: {
          ...account,
          botId: bot.id,
          threadId: thread.id,
          sessionId: id,
          hideVendors: true,
          roleId: role.id,
        },
        operationId: run.id,
        invocationId: id,
        signal: new AbortController().signal,
        services: {
          effects,
          confirmation: createSendConfirmation({ prisma, effects }),
        },
        memo: { getMemo: async () => undefined, setMemo: async () => {} },
        progress: () => {},
      };
      const input = {
        operation: "calibration_round",
        candidateKeys: selected.map((p) => p.key),
      };
      const tool = researchTool(deps);
      const result = (await tool.run(input, call)) as {
        shownToRecruiter: { artifactId: string; messageId: string };
        counted: number;
        verifiedAwaitingPresentation?: number;
        verifiedInResults: number;
      };
      expect(result).toMatchObject({ chatDelivery: expect.stringContaining("already see this round") });
      expect(result.verifiedInResults).toBe(result.counted + (result.verifiedAwaitingPresentation ?? 0));
      const receipt = result.shownToRecruiter;
      const message = await prisma.message.findUniqueOrThrow({
        where: { id: receipt.messageId },
      });
      const blocks = message.blocks as MessageBlock[];
      expect(blocks).toHaveLength(2);
      const [roster, attachment] = blocks;
      expect(attachment).toMatchObject({
        kind: "file",
        artifactId: receipt.artifactId,
        mimeType: "text/csv",
        name: "calibration-round-1.csv",
      });
      expect(roster?.kind).toBe("text");
      if (roster?.kind !== "text") throw new Error("Missing chat roster");
      const { row, bytes } = await readActorArtifact(deps, actor, {
        artifactId: receipt.artifactId,
      });
      expect(row.runId).toBe(run.id);
      const downloaded = await getSpaceArtifact(deps, actor, {
        artifactId: receipt.artifactId,
        groupId: group.id,
        contextBotId: bot.id,
      });
      const downloadedBytes = Buffer.from(downloaded.contentBase64, "base64");
      expect(downloadedBytes).toEqual(Buffer.from(bytes));
      const csv = parseCsv(downloadedBytes.toString("utf8"));
      expect(csv.rowCount).toBe(10);
      expect(downloadedBytes.toString("utf8")).not.toMatch(/\bExa\b/i);
      const recorded = await prisma.recruitingCalibrationRound.findFirstOrThrow({
        where: { roleId: role.id },
      });
      const decoded = csv.rows.map((row) =>
        Object.fromEntries(csv.header.map((h, i) => [h, row[i]])),
      );
      expect(decoded.map((r) => r.Name)).toEqual(
        recorded.candidateKeys.map((key) => selected.find((p) => p.key === key)?.name),
      );
      expect(decoded.at(-1)?.Qualification).toBe("pending");
      for (const [i, r] of decoded.entries()) {
        const p = selected.find((p) => p.name === r.Name)!;
        if (r.Qualification === "verified") {
          const scopeLabel = p.key.endsWith("-0")
            ? "Candidate-level source"
            : "Requirement-level source";
          expect(r["Evidence and sources"]).toContain(`${scopeLabel}: ${p.source}`);
        }
        expect(roster.text).toContain(`${i + 1}. **[${p.name}](${p.profile})**`);
        expect(r).toMatchObject({
          Number: String(i + 1),
          "Hiring role": title,
          Round: "1",
          Name: p.name,
          Grade: p.key.endsWith("-9") ? "Partial" : "Strong",
          "Match score": "90",
          "Current title": p.title,
          LinkedIn: p.profile,
          Résumé: p.cv ?? "Not on file",
          "Selection reason": p.reason,
          "Evidence and sources": expect.stringContaining(p.source),
          "Outstanding requirements":
            r.Qualification === "pending" ? expect.stringContaining(statement) : "",
        });
        expect(r["Evidence and sources"]).toContain(
          "Evidence for person " + p.key.split("-").at(-1),
        );
        if (r.Qualification === "pending") {
          expect(r["Evidence and sources"]).toContain(
            "Search finding: confirmed | Evidence check: insufficient",
          );
          expect(r["Outstanding requirements"]).toContain("No source is linked to that finding.");
        } else {
          expect(r["Evidence and sources"]).toContain("Evidence check: confirmed");
          expect(r["Evidence and sources"]).toContain("Search finding: confirmed");
        }
        if (p.cv) expect(r.Company).toBe("'=formula");
      }
      expect(await tool.run(input, call)).toMatchObject({
        shownToRecruiter: receipt,
      });
      expect(
        await prisma.artifact.count({
          where: { ...account, name: "calibration-round-1.csv" },
        }),
      ).toBe(1);
      await expect(
        readActorArtifact(
          deps,
          { ...account, userId: "another" },
          { artifactId: receipt.artifactId },
        ),
      ).rejects.toThrow();
      await approveRecruitingCalibrationRound(prisma, actor, { threadId: thread.id, round: 1 });
      const additional = people[10]!;
      const nextInput = { operation: "calibration_round", candidateKeys: [additional.key] };
      const nextCall = { ...call, invocationId: id + "-next" };
      const next = (await tool.run(nextInput, nextCall)) as typeof result;
      const nextReceipt = next.shownToRecruiter;
      expect(nextReceipt.artifactId).not.toBe(receipt.artifactId);
      const nextMessage = await prisma.message.findUniqueOrThrow({
        where: { id: nextReceipt.messageId },
      });
      expect(nextMessage.blocks).toEqual([
        expect.objectContaining({ kind: "text", text: expect.stringContaining(additional.name) }),
        expect.objectContaining({
          kind: "file",
          name: "candidates-round-2.csv",
          artifactId: nextReceipt.artifactId,
        }),
      ]);
      const nextFile = await getSpaceArtifact(deps, actor, {
        artifactId: nextReceipt.artifactId,
        groupId: group.id,
        contextBotId: bot.id,
      });
      const nextCsv = parseCsv(Buffer.from(nextFile.contentBase64, "base64").toString("utf8"));
      expect(nextCsv.rowCount).toBe(1);
      expect(
        Object.fromEntries(nextCsv.header.map((field, i) => [field, nextCsv.rows[0]![i]])),
      ).toMatchObject({
        Name: additional.name,
        LinkedIn: additional.profile,
        Round: "2",
        Qualification: "verified",
        "Evidence and sources": expect.stringContaining(additional.source),
      });
      expect(await tool.run(nextInput, nextCall)).toMatchObject({ shownToRecruiter: nextReceipt });
      expect(await prisma.artifact.count({ where: { ...account, mimeType: "text/csv" } })).toBe(2);
    } finally {
      await prisma.space.deleteMany({ where: { id } });
      await prisma.user.deleteMany({ where: { id } });
      await prisma.organization.deleteMany({ where: { id } });
      await prisma.$disconnect();
      await db.pool.end();
      await rm(dir, { recursive: true, force: true });
    }
  },
);
