import type { ArtifactStore } from "@rakazo/adapter-kit";
import type { PrismaClient } from "@rakazo/db";
import {
  getRecruitingWorkspace,
  readRecruitingClientCompany,
  recruitingRoleClientSection,
} from "@rakazo/db";
import type { SendCardDisplay } from "../../../approval-ask.js";
import { artifactReadFromTool } from "../../../artifact-read.js";
import { wordsInConversation } from "../../../named-address.js";
import type { TextJudge } from "../../../recruiting/judge/judge.js";
import { htmlToPlainText } from "../../../web/keyless-http-web.js";
import type { ToolCall } from "../contract.js";

/** The sends whose emails a candidate reads, checked against the role's records before their card. */
const CANDIDATE_EMAILS = new Set([
  "native_instantly_activate_campaign",
  "native_instantly_send_test_email",
  "native_instantly_change_role_emails",
]);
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

/** The distinct emails a card would send, as the candidate reads them. */
function cardEmails(display: SendCardDisplay | undefined) {
  const emails: { subject: string; body: string }[] = [];
  const add = (email: { subject?: string; body: string } | null | undefined) => {
    if (!email?.body) return;
    const body = /<[a-z][^>]*>/i.test(email.body) ? htmlToPlainText(email.body) : email.body;
    emails.push({ subject: email.subject ?? "", body });
  };
  const activation = display?.instantlyActivation;
  if (activation) {
    add(activation.firstEmail);
    for (const email of activation.followUps ?? []) add(email);
    for (const person of activation.recipients) {
      add(person.firstEmail);
      for (const email of person.followUps ?? []) add(email);
    }
  }
  for (const email of display?.instantlyTest?.emails ?? []) add(email);
  for (const email of display?.instantlyEmailChange?.emails ?? []) add(email);
  const seen = new Set<string>();
  return emails.filter((email) => {
    const key = `${email.subject}\n${email.body}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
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

const normal = (text: string) => text.replace(/\s+/g, " ").trim().toLowerCase();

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
 * Before a candidate email's card, a judge other than the agent that wrote it reads each email
 * beside the role's records (its brief, the client company's context and the recruiter's own
 * words) and says whether it states anything they do not (user 12-18 "发之前跟我们对比", 12-19 card:
 * independent check). The judge reads the words; code reads only its probabilities (P9). Returns
 * why the card is refused, or undefined when every email states only what the records say.
 */
export async function reviewEmailFacts(
  deps: {
    prisma: PrismaClient;
    artifacts?: ArtifactStore;
    judge?: { resolve(): Promise<TextJudge | undefined> };
  },
  call: ToolCall,
  toolName: string | undefined,
  display: SendCardDisplay | undefined,
  args: Record<string, unknown> = {},
): Promise<string | undefined> {
  if (!deps.judge || !toolName || !CANDIDATE_EMAILS.has(toolName)) return undefined;
  const emails = cardEmails(display);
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
  const unchecked =
    "Nothing was sent: the check of these emails against the role's records could not run, so they were not shown.";
  const yesAll = judge?.yesAll?.bind(judge);
  if (!yesAll) return unchecked;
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
        {
          [key]: batch,
          records,
        },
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
  if (!stating) return unchecked;
  if (!stating.length) return undefined;
  // The sentences of the emails the judge doubted, each read on its own, so the answer names them.
  const kept = new Set(
    (Array.isArray(args.recruiter_kept) ? args.recruiter_kept : [])
      .filter((item): item is string => typeof item === "string")
      .map(normal),
  );
  const sentences = [...new Set(stating.flatMap((index) => sentencesOf(emails[index]!)))].filter(
    (sentence) => !kept.has(normal(sentence)),
  );
  const unsupported = await ask(
    sentences.map((text, index) => ({ n: index + 1, text })),
    "sentences",
    SENTENCE_QUESTION,
  );
  if (!unsupported) return unchecked;
  if (!unsupported.length) return undefined;
  return `Nothing was sent: checked against the role's brief, its job post, the client company's context and the recruiter's own words, these sentences state something none of them says: ${unsupported
    .map((index) => JSON.stringify(sentences[index]))
    .join("; ")}.`;
}
