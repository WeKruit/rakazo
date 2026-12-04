import type { ArtifactStore, AdapterContext } from "@rakazo/adapter-kit";
import type { Actor, ExaRunBinding } from "@rakazo/contracts";
import { boundDirectApprovalRequest } from "@rakazo/core";
import type { PrismaClient, Prisma } from "@rakazo/db";
import { saveRecruitingPeopleSearch } from "../recruiting-tools.js";

/** A completed synthetic native receipt with three people, only two of whom have cited source text. */
export async function saveLanguageCapacityFixture({
  prisma,
  artifacts,
  actor,
  scope,
  route,
  criterion,
  operationId,
  requestId,
}: {
  prisma: PrismaClient;
  artifacts: ArtifactStore;
  actor: Actor;
  scope: Pick<AdapterContext, "userId" | "spaceId" | "botId"> & {
    roleId: string;
  };
  route: Parameters<typeof boundDirectApprovalRequest>[0];
  criterion: ExaRunBinding["hardCriteria"][number];
  operationId: string;
  requestId: string;
}) {
  const context = {
    ...scope,
    runId: operationId,
    operationId,
    traceId: operationId,
    signal: new AbortController().signal,
  };
  const runId = "agent_run_" + crypto.randomUUID();
  const creationKey = crypto.randomUUID();
  const people = ["one", "two", "no-original"].map((id, i) => ({
    name: "Synthetic " + id,
    linkedin_url: "https://www.linkedin.com/in/test-language-" + id,
    source_profile_text: i < 2 ? "Spanish: professional working proficiency" : null,
    hard_criteria: [
      {
        id: criterion.id,
        status: "confirmed",
        verification_method: "spoken_language",
        evidence: "Reported professional proficiency.",
      },
    ],
  }));
  const terminal = {
    id: runId,
    status: "completed",
    output: {
      structured: { people },
      grounding: people.flatMap((person, i) =>
        ["", ".source_profile_text"].map((suffix) => ({
          field: `structured.people[${i}]${suffix}`,
          citations: [{ url: person.linkedin_url }],
        })),
      ),
    },
  };
  const result = {
    content: [{ type: "text", text: JSON.stringify(terminal) }],
    recruitingSearchBinding: {
      roleId: scope.roleId,
      requestId,
      requirementsRevision: 1,
      hardCriteria: [criterion],
      candidateKeys: [],
      runId,
      creationKey,
      createdAt: new Date().toISOString(),
    },
  };
  const native = await prisma.externalEffect.create({
    data: {
      runId: operationId,
      kind: "mcp",
      spaceId: scope.spaceId,
      status: "completed",
      idempotencyKey: creationKey,
      request: boundDirectApprovalRequest(
        route,
        { query: criterion.statement },
        "__rakazoCatalogTool",
      ) as Prisma.InputJsonValue,
      result,
    },
  });
  const input = { operation: "save_search" as const, expectedRoleRevision: 1 };
  const saving = await prisma.externalEffect.create({
    data: {
      spaceId: scope.spaceId,
      runId: operationId,
      kind: "recruiting_research",
      status: "executing",
      request: input,
      idempotencyKey: crypto.randomUUID(),
    },
  });
  await saveRecruitingPeopleSearch(
    { prisma, artifacts },
    {
      actor,
      sourceMessageId: requestId,
      runId: operationId,
      effectId: saving.id,
      effectRequest: input,
    },
    input,
    context,
    native.id,
  );
  return saving;
}
