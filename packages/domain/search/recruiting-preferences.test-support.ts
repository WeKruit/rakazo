import type { Actor, ExaAssessmentEvidence, RecruitingSourceRef } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import { expect, it } from "vitest";
import * as recruiting from "../index.js";

export function preferenceChecks(
  actor: Actor,
  suffix: string,
  setup: () => Promise<{
    prisma: PrismaClient;
    roleId: string;
    title: string;
    ref: RecruitingSourceRef;
    requestId: string;
  }>,
) {
  it("lists graded people whose findings miss a current nice-to-have and saves them without touching the grade", async () => {
    // Prod 12-15 / user 12-19: a nice-to-have added mid-search was kept "for the next round" while
    // the people already found were never read against it.
    const { prisma, roleId, title, ref, requestId } = await setup();
    const criterion = (id: string, statement: string, priority: "hard" | "preferred") => ({
      id, priority, verificationMethod: "profile" as const,
      expression: { kind: "atom" as const, id, statement }, sourceRefs: [ref], definitionQuestions: [],
    });
    await recruiting.reviseRecruitingRole(prisma, actor, {
      roleId, expectedRevision: 1, title: title, sourceRefs: [ref], preferences: ["Ideally image generation"],
      definitionQuestions: [], criteria: [criterion("pytorch", "Strong PyTorch", "hard"), criterion("video", "Video generation", "preferred")],
    });
    // Branch play 12-19: the role saved the nice-to-have as a preference line, not a criterion.
    const preferred = await recruiting.rolePreferredCriteria(prisma, roleId);
    expect(preferred.map((p) => p.statement)).toEqual(["Video generation", "Ideally image generation"]);
    expect(preferred[1]!.id).toMatch(/^preference:/);
    const { revision } = await recruiting.roleHardRequirementsSnapshot(prisma, { roleId });
    const graded = `linkedin:/in/graded-${suffix}`;
    const ungraded = `linkedin:/in/ungraded-${suffix}`;
    await prisma.recruitingCandidate.createMany({ data: [{ roleId, candidateKey: graded }, { roleId, candidateKey: ungraded }] });
    const confirmed = { id: "pytorch", statement: "Strong PyTorch", status: "confirmed" as const, evidence: "PyTorch",
      sourceUrls: ["https://example.test/profile"] };
    await recruiting.saveExaAssessment(prisma, roleId, graded, revision, {
      creationKey: `pref-${suffix}`, runId: "agent_run_pref", sourceEffectId: "effect-pref",
      createdAt: new Date().toISOString(), requestId: requestId, sourceUrls: ["https://example.test/profile"],
      hardCriteria: [confirmed],
    });
    expect((await recruiting.shownPreferenceChecks(prisma, roleId, preferred.slice(0, 1))).missing).toEqual([graded]);
    const video = { id: "video", statement: "Video generation", status: "confirmed" as const, evidence: "Sora team",
      sourceUrls: ["https://example.test/profile"] };
    expect(await recruiting.savePreferenceFindings(prisma, roleId, revision, preferred, [{ candidateKey: graded, findings: [video] }])).toBe(1);
    expect((await recruiting.shownPreferenceChecks(prisma, roleId, preferred.slice(0, 1))).missing).toEqual([]);
    // The recruiter rewords the criterion; its id stays, and the old finding no longer covers it.
    expect((await recruiting.shownPreferenceChecks(prisma, roleId, [{ id: "video", statement: "Image generation" }])).missing)
      .toEqual([graded]);
    const saved = await prisma.recruitingAssessment.findUniqueOrThrow({
      where: { roleId_candidateKey_requirementsRevision: { roleId, candidateKey: graded, requirementsRevision: revision } },
    });
    const evidence = saved.exaEvidence as { hardCriteria: unknown[]; preferredCriteria: unknown[] };
    expect(evidence.hardCriteria).toEqual([confirmed]);
    expect(evidence.preferredCriteria).toEqual([video]);
  });

  it("keeps a newer nice-to-have finding when a later search receipt read older words", async () => {
    // P7 review 12-20 F3: a hard recheck read "Video generation", the recruiter reworded only the
    // nice-to-have, its check saved the new words, then the recheck's newer receipt replaced them.
    const { prisma, roleId, title, ref, requestId } = await setup();
    const criterion = (id: string, statement: string, priority: "hard" | "preferred") => ({
      id,
      priority,
      verificationMethod: "profile" as const,
      expression: { kind: "atom" as const, id, statement },
      sourceRefs: [ref],
      definitionQuestions: [],
    });
    const revise = (expectedRevision: number, statement: string) =>
      recruiting.reviseRecruitingRole(prisma, actor, {
        roleId,
        expectedRevision,
        title: title,
        sourceRefs: [ref],
        preferences: [],
        definitionQuestions: [],
        criteria: [
          criterion("pytorch", "Strong PyTorch", "hard"),
          criterion("video", statement, "preferred"),
        ],
      });
    await revise(1, "Video generation");
    const { revision } = await recruiting.roleHardRequirementsSnapshot(prisma, { roleId });
    const person = `linkedin:/in/reworded-${suffix}`;
    await prisma.recruitingCandidate.create({ data: { roleId, candidateKey: person } });
    const hard = (evidence: string) => ({
      id: "pytorch",
      statement: "Strong PyTorch",
      status: "confirmed" as const,
      evidence,
      sources: [{ url: "https://example.test/profile", scope: "finding" as const }],
      sourceUrls: ["https://example.test/profile"],
    });
    const receipt = (
      at: string,
      evidence: string,
      preferredCriteria?: ExaAssessmentEvidence["preferredCriteria"],
    ) => ({
      creationKey: `reword-${at}-${suffix}`,
      runId: "agent_run_reword",
      sourceEffectId: `effect-${at}`,
      createdAt: at,
      requestId: requestId,
      sourceUrls: ["https://example.test/profile"],
      hardCriteria: [hard(evidence)],
      ...(preferredCriteria ? { preferredCriteria } : {}),
    });
    await recruiting.saveExaAssessment(
      prisma,
      roleId,
      person,
      revision,
      receipt("2026-12-20T00:00:00.000Z", "PyTorch"),
    );
    await revise(2, "Image generation");
    expect((await recruiting.roleHardRequirementsSnapshot(prisma, { roleId })).revision).toBe(
      revision,
    );
    const image = {
      id: "video",
      statement: "Image generation",
      status: "confirmed" as const,
      evidence: "Imagen",
      sourceUrls: ["https://example.test/profile"],
    };
    const current = await recruiting.rolePreferredCriteria(prisma, roleId);
    expect(
      await recruiting.savePreferenceFindings(prisma, roleId, revision, current, [
        { candidateKey: person, findings: [image] },
      ]),
    ).toBe(1);
    const stale = {
      id: "video",
      statement: "Video generation",
      status: "contradicted" as const,
      evidence: "No video",
      sourceUrls: ["https://example.test/profile"],
    };
    await recruiting.saveExaAssessments(prisma, roleId, [
      {
        candidateKey: person,
        revision,
        evidence: receipt("2026-12-20T01:00:00.000Z", "PyTorch 2", [stale]),
      },
    ]);
    const saved = await prisma.recruitingAssessment.findUniqueOrThrow({
      where: {
        roleId_candidateKey_requirementsRevision: {
          roleId,
          candidateKey: person,
          requirementsRevision: revision,
        },
      },
    });
    const evidence = saved.exaEvidence as {
      hardCriteria: unknown[];
      preferredCriteria?: unknown[];
    };
    expect(evidence.hardCriteria).toEqual([hard("PyTorch 2")]);
    expect(evidence.preferredCriteria).toEqual([image]);
    expect((await recruiting.shownPreferenceChecks(prisma, roleId, current)).missing).toEqual([]);
    // Losing access to the page isn't new evidence against the existing finding.
    await recruiting.savePreferenceFindings(prisma, roleId, revision, current, [{
      candidateKey: person,
      findings: [{ ...image, status: "insufficient", evidence: "", sourceUrls: [], verificationIssue: "read_failed" }],
    }]);
    const results = () => recruiting.readRecruitingAssessmentPage(prisma, roleId, [person]);
    expect((await results()).assessments.get(person)?.niceToHaves).toContain("Imagen");
    await revise(3, "Video production");
    const changed = await results();
    expect(changed.assessments.get(person)?.niceToHaves).toBeUndefined();
    expect(changed.evidenceByKey.get(person)).not.toHaveProperty("preferredCriteria");
  });
}
