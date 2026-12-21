import type { EmailOwner } from "@rakazo/contracts";
import { EMAIL_OWNERS } from "@rakazo/contracts";
import type { FoundEmail } from "@rakazo/domain/candidates";
import type { TextJudge } from "../judge/judge.js";

/** The deployment's judge, read on each use so a new key applies at once. */
export type EmailOwnerJudge = { resolve(): Promise<Pick<TextJudge, "choose"> | undefined> };

/** What each reading means; the judge picks one per address against the person's name. */
const OWNER_OPTIONS: Record<EmailOwner, string> = {
  own: "A personal mailbox whose name part plainly is this person's own name, initials or a spelling of them",
  unclear:
    "A personal mailbox whose name part is a nickname, handle, a different first or last name, or otherwise not clearly this person's name, without plainly naming someone else",
  someone_else: "The name part plainly names a different person",
  school: "A school or university mailbox",
  company: "A mailbox at a company or organization, such as a current or former employer",
};
const instructions = (address: string) =>
  `Whose mailbox is the email address ${address}, read against this person's name and current company?`;
/** People judged at once; each is one request covering all of their addresses. */
const PARALLEL = 8;

/**
 * Sets the judge's reading of each not yet judged address: the person's own, unclear, someone
 * else's, a school's or a company's. An address the judge could not answer stays unjudged.
 */
export async function judgeEmailOwners(
  judge: EmailOwnerJudge | undefined,
  people: readonly { name: string; company?: string; emails: FoundEmail[] }[],
  signal?: AbortSignal,
): Promise<void> {
  const open = people.filter((person) => person.emails.some((email) => !email.owner));
  if (!open.length) return;
  const service = await judge?.resolve().catch(() => undefined);
  if (!service?.choose) return;
  const choose = service.choose.bind(service);
  let next = 0;
  const work = async () => {
    for (let person = open[next++]; person; person = open[next++]) {
      const emails = person.emails.filter((email) => !email.owner);
      const chosen = await choose(
        Object.fromEntries(
          emails.map((email, index) => [
            `e${index}`,
            { instructions: instructions(email.address), options: OWNER_OPTIONS },
          ]),
        ),
        { person: person.name, ...(person.company ? { current_company: person.company } : {}) },
        signal,
      );
      for (const [index, email] of emails.entries()) {
        const owner = chosen?.get(`e${index}`);
        if (owner && (EMAIL_OWNERS as readonly string[]).includes(owner))
          email.owner = owner as EmailOwner;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(PARALLEL, open.length) }, work));
}
