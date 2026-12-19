import type { PrismaClient } from "@rakazo/db";
import {
  getRecruitingWorkspace,
  readRecruitingClientCompany,
  recruitingRoleClientSection,
} from "@rakazo/db";
import type { SendCardDisplay } from "../../../approval-ask.js";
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
/** One request holds this many emails; a card with more distinct emails is checked in batches. */
const PER_REQUEST = 10;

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

const QUESTION = (n: number) =>
  `Does email ${n} in "emails" state any fact that "records" do not state: anything about the role, its pay, place, schedule or work, the company, the recipient or their background, or anything else that could be untrue? A greeting with the recipient's first name, the request to reply, the sign-off with the sender's name, courtesy phrases and a "[Test]" mark state no fact. Wording that says the same as a record counts as stated.`;

/**
 * Before a candidate email's card, a judge other than the agent that wrote it reads each email
 * beside the role's records (its brief, the client company's context and the recruiter's own
 * words) and says whether it states anything they do not (user 12-18 "发之前跟我们对比", 12-19 card:
 * independent check). The judge reads the words; code reads only its probabilities (P9). Returns
 * why the card is refused, or undefined when every email states only what the records say.
 */
export async function reviewEmailFacts(
  deps: { prisma: PrismaClient; judge?: { resolve(): Promise<TextJudge | undefined> } },
  call: ToolCall,
  toolName: string | undefined,
  display: SendCardDisplay | undefined,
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
    clientCompany: client ? textOf(client) : "",
    recruiterWords: (await wordsInConversation(deps.prisma, call.operationId)).join("\n\n"),
  };
  const judge = await deps.judge.resolve().catch(() => undefined);
  const unchecked =
    "Nothing was sent: the check of these emails against the role's records could not run, so they were not shown.";
  if (!judge?.yesAll) return unchecked;
  const stating: number[] = [];
  for (let start = 0; start < emails.length; start += PER_REQUEST) {
    const batch = emails.slice(start, start + PER_REQUEST);
    const questions = Object.fromEntries(
      batch.map((_, index) => [String(index), QUESTION(index + 1)]),
    );
    const answers = await judge
      .yesAll(questions, {
        emails: batch.map((email, index) => ({
          n: index + 1,
          subject: email.subject,
          body: email.body,
        })),
        records,
      })
      .catch(() => undefined);
    if (!answers || answers.size !== batch.length) return unchecked;
    for (const [id, p] of answers) if (p >= 0.5) stating.push(start + Number(id));
  }
  if (!stating.length) return undefined;
  return `Nothing was sent: checked against the role's brief, the client company's context and the recruiter's own words, ${stating
    .map((index) => `"${emails[index]!.subject || emails[index]!.body.slice(0, 60)}"`)
    .join(", ")} states something none of them says.`;
}
