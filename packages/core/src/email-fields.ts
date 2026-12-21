/**
 * The per-person fields a role's emails use, as the recruiter reads them: filled in for one
 * person the way that person receives the email, or as a readable marker while editing
 * (user 12-18: the page showed raw {{first_name}} chips instead of the email as sent).
 */
export type EmailPersonFields = {
  first_name?: string;
  last_name?: string;
  company_name?: string;
};

const FIELDS: Record<string, keyof EmailPersonFields> = {
  firstName: "first_name",
  first_name: "first_name",
  lastName: "last_name",
  last_name: "last_name",
  companyName: "company_name",
  company_name: "company_name",
};
const VARIABLE = /\{\{\s*([^{}]*?)\s*\}\}/g;

/** The text as this person gets it; a field they have no value for is left blank, as a send does. */
export function fillEmailFields(text: string, person: EmailPersonFields): string {
  return text.replace(VARIABLE, (whole, name: string) => {
    const field = FIELDS[name];
    return field ? (person[field]?.trim() ?? "") : whole;
  });
}

/** Markers the recruiter types and reads while editing, one per field, mapped to the sender's variable. */
export const EMAIL_FIELD_MARKERS: readonly {
  marker: string;
  variable: string;
  field: keyof EmailPersonFields;
}[] = [
  { marker: "[First name]", variable: "{{firstName}}", field: "first_name" },
  { marker: "[Last name]", variable: "{{lastName}}", field: "last_name" },
  { marker: "[Company]", variable: "{{companyName}}", field: "company_name" },
];

/** Stored text → editable text: each known field reads as its marker. */
export function emailFieldsToMarkers(text: string): string {
  return text.replace(VARIABLE, (whole, name: string) => {
    const field = FIELDS[name];
    return EMAIL_FIELD_MARKERS.find((entry) => entry.field === field)?.marker ?? whole;
  });
}

/** Edited text → stored text: each marker becomes the sender's variable again. */
export function emailMarkersToFields(text: string): string {
  return EMAIL_FIELD_MARKERS.reduce(
    (current, entry) => current.split(entry.marker).join(entry.variable),
    text,
  );
}

export type EmailRecipient = EmailPersonFields & {
  email: string;
  emailType?: "work" | "personal";
};

/** "Ada Chen <ada@x.test>", the usual way to write a person with their address, or one value. */
export function recipientParts(entry: string): { value: string; name?: string } {
  const named = /^\s*"?([^"<>]*?)"?\s*<([^<>\s]+@[^<>\s]+)>\s*$/.exec(entry);
  return named?.[1]
    ? { value: named[2]!.toLowerCase(), name: named[1] }
    : { value: (named?.[2] ?? entry).trim().toLowerCase() };
}

export const recipientName = (person: EmailPersonFields) =>
  [person.first_name, person.last_name].filter((part) => typeof part === "string" && part.trim()).join(" ");

/** Resolve a unique address or name, preserving the original person for the send card. */
export function matchRecipient<T extends EmailRecipient>(people: T[], wanted: string) {
  const value = recipientParts(wanted).value;
  for (const pick of [
    (person: T) => person.email.toLowerCase() === value,
    (person: T) =>
      recipientName(person).toLowerCase() === value || person.first_name?.toLowerCase() === value,
  ]) {
    const hits = people.filter(pick);
    if (hits.length) return hits.length === 1 ? hits[0] : undefined;
  }
  return undefined;
}
