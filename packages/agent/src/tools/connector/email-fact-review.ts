import type { ArtifactStore } from "@rakazo/adapter-kit";
import type { PrismaClient } from "@rakazo/db";
import { getRecruitingWorkspace } from "@rakazo/domain/roles"
import { readRecruitingClientCompany, recruitingRoleClientSection } from "@rakazo/domain/crm";
import { artifactReadFromTool } from "@rakazo/adapters/modules/artifact-read";
import { wordsInConversation } from "@rakazo/adapters/modules/named-address";
import type { TextJudge } from "@rakazo/adapters/modules/recruiting/judge/judge";
import { htmlToPlainText } from "@rakazo/adapters/modules/web/keyless-http-web";
import type { ToolCall } from "../../../tools/_kit/contract.js";

/** One request holds this many questions; more are asked in batches. */
const PER_REQUEST = 10;
/** The job post and other files the role was built from, as much as the judge reads of them. */
const MATERIAL_MAX = 40_000;

/** Every string value of a record, one per line, so the judge reads the record's own words. */
function textOf(value: unknown): string {
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (Array.isArray(value)) return value.map(textOf).filter(Boolean).join("\n");
  if (value && typeof value === "object")
    return Object.entries(value)
      .map(([key, entry]) => {
        const text = textOf(entry);
        return text ? `${key}: ${text}` : "";
      })
      .filter(Boolean)
      .join("\n");
  return "";
}

const STATES =
  'state any fact that "records" do not state: anything about the role, its pay, place, schedule or work, the company, the recipient or their background, or anything else that could be untrue? A greeting with the recipient\'s first name, the request to reply, the sign-off with the sender\'s name, courtesy phrases and a "[Test]" mark state no fact. Wording that says the same as a record counts as stated.';
const EMAIL_QUESTION = (n: number) => `Does email ${n} in "emails" ${STATES}`;
const SENTENCE_QUESTION = (n: number) => `Does sentence ${n} in "sentences" ${STATES}`;

/** An email's sentences as the candidate reads them: its lines, and the sentences within a line. */
function sentencesOf(email: { subject: string; body: string }) {
  const lines = [email.subject, ...email.body.split("\n")]
    .map((line) => line.trim())
    .filter(Boolean);
  return lines.flatMap((line) =>
    line.split(/(?<=[.!?])\s+(?=[A-Z0-9"“(])/).map((part) => part.trim()),
  );
}

/** The texts of the files and pages the role's saved definition cites (its job post above all). */
async function roleMaterial(
  deps: { prisma: PrismaClient; artifacts?: ArtifactStore },
  actor: { spaceId: string; userId: string },
  revision: unknown,
) {
  if (!deps.artifacts) return "";
  const ids = new Set<string>();
  const walk = (value: unknown) => {
    if (Array.isArray(value)) for (const entry of value) walk(entry);
    else if (value && typeof value === "object")
      for (const [key, entry] of Object.entries(value)) {
        if (key === "artifactId" && typeof entry === "string") ids.add(entry);
        else walk(entry);
      }
  };
  walk(revision);
  const texts: string[] = [];
  for (const artifactId of ids) {
    const read = await artifactReadFromTool(
      { prisma: deps.prisma, artifacts: deps.artifacts },
      actor,
      { artifactId },
      undefined,
      "complete",
    ).catch(() => undefined);
    if (read && "text" in read && typeof read.text === "string") texts.push(read.text);
  }
  return texts.join("\n\n").slice(0, MATERIAL_MAX);
}

/**
 * After a role saves its emails, a judge other than the agent that wrote them reads each one beside
 * the role's records (its brief, its job post, the client company's context and the recruiter's own
 * words); for an email it doubts, each sentence on its own (user 12-18 "发之前跟我们对比", 12-19
 * card: independent check). What it finds is a fact in the save's result for the role to act on:
 * it never stops the save, a card or a send (user 12-19 "为什么有拦截"). Code reads only the
 * judge's probabilities (P9). Undefined when there is nothing to report.
 */
export async function emailFactFindings(
  deps: {
    prisma: PrismaClient;
    artifacts?: ArtifactStore;
    judge?: { resolve(): Promise<TextJudge | undefined> };
  },
  call: ToolCall,
  steps: readonly { subject?: unknown; body?: unknown }[],
): Promise<{ noRecordFor: string[] } | { factCheck: "not run" } | undefined> {
  if (!deps.judge) return undefined;
  const emails = steps.flatMap((step) => {
    if (typeof step.body !== "string" || !step.body.trim()) return [];
    const body = /<[a-z][^>]*>/i.test(step.body) ? htmlToPlainText(step.body) : step.body;
    return [{ subject: typeof step.subject === "string" ? step.subject : "", body }];
  });
  if (!emails.length) return undefined;
  const { scope } = call;
  const actor = { spaceId: scope.spaceId, userId: scope.userId } as Parameters<
    typeof getRecruitingWorkspace
  >[1];
  const workspace = await getRecruitingWorkspace(deps.prisma, actor, {
    threadId: scope.threadId,
  }).catch(() => null);
  const section = workspace
    ? await recruitingRoleClientSection(deps.prisma, actor, {
        threadId: scope.threadId,
        roleId: workspace.role.id,
      }).catch(() => null)
    : null;
  const client = section
    ? await readRecruitingClientCompany(deps.prisma, actor, section).catch(() => null)
    : null;
  const records = {
    role: workspace ? textOf({ role: workspace.role, brief: workspace.revision }) : "",
    jobPost: workspace ? await roleMaterial(deps, actor, workspace.revision) : "",
    clientCompany: client ? textOf(client) : "",
    recruiterWords: (await wordsInConversation(deps.prisma, call.operationId)).join("\n\n"),
  };
  const judge = await deps.judge.resolve().catch(() => undefined);
  const yesAll = judge?.yesAll?.bind(judge);
  if (!yesAll) return { factCheck: "not run" };
  // Asks each question about the items in batches; the indexes it says yes to, or undefined.
  const ask = async (
    items: readonly unknown[],
    key: "emails" | "sentences",
    question: (n: number) => string,
  ) => {
    const yes: number[] = [];
    for (let start = 0; start < items.length; start += PER_REQUEST) {
      const batch = items.slice(start, start + PER_REQUEST);
      const answers = await yesAll(
        Object.fromEntries(batch.map((_, index) => [String(index), question(index + 1)])),
        { [key]: batch, records },
      ).catch(() => undefined);
      if (!answers || answers.size !== batch.length) return undefined;
      for (const [id, p] of answers) if (p >= 0.5) yes.push(start + Number(id));
    }
    return yes;
  };
  const stating = await ask(
    emails.map((email, index) => ({ n: index + 1, subject: email.subject, body: email.body })),
    "emails",
    EMAIL_QUESTION,
  );
  if (!stating) return { factCheck: "not run" };
  if (!stating.length) return undefined;
  const sentences = [...new Set(stating.flatMap((index) => sentencesOf(emails[index]!)))];
  const unsupported = await ask(
    sentences.map((text, index) => ({ n: index + 1, text })),
    "sentences",
    SENTENCE_QUESTION,
  );
  if (!unsupported) return { factCheck: "not run" };
  return unsupported.length
    ? { noRecordFor: unsupported.map((index) => sentences[index]!) }
    : undefined;
}
