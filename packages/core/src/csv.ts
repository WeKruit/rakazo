export const CSV_MAX_ROWS = 5000;
export const CSV_MAX_BYTES = 2 * 1024 * 1024;

export interface ParsedCsv {
  header: string[];
  rows: string[][];
  rowCount: number;
  truncated: boolean;
}

/** RFC 4180 parser: quoted fields, "" escapes, embedded newlines, CRLF, leading BOM. */
export function parseCsv(input: string): ParsedCsv {
  let text = input.charCodeAt(0) === 0xfeff ? input.slice(1) : input;
  let truncated = false;
  // ponytail: cut by UTF-16 length ≈ bytes for ASCII; a partial last row is dropped below.
  if (new TextEncoder().encode(text).length > CSV_MAX_BYTES) {
    text = text.slice(0, CSV_MAX_BYTES);
    const cut = Math.max(text.lastIndexOf("\n"), 0);
    text = text.slice(0, cut);
    truncated = true;
  }
  const all: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  let pending = false; // row has content (a separator or char was seen)
  const endRow = () => {
    row.push(field);
    if (row.length > 1 || row[0] !== "") all.push(row);
    row = [];
    field = "";
    pending = false;
  };
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c !== '"') field += c;
      else if (text[i + 1] === '"') {
        field += '"';
        i++;
      } else quoted = false;
    } else if (c === '"') {
      quoted = true;
      pending = true;
    } else if (c === ",") {
      row.push(field);
      field = "";
      pending = true;
    } else if (c === "\n" || c === "\r") {
      if (c === "\r" && text[i + 1] === "\n") i++;
      endRow();
    } else {
      field += c;
      pending = true;
    }
  }
  if (pending || field !== "" || row.length) endRow();
  const header = all[0] ?? [];
  let rows = all.slice(1);
  if (rows.length > CSV_MAX_ROWS) {
    rows = rows.slice(0, CSV_MAX_ROWS);
    truncated = true;
  }
  return { header, rows, rowCount: rows.length, truncated };
}

/**
 * A spreadsheet-safe CSV file: every cell quoted, a leading formula character neutralised, CRLF
 * lines and a BOM so spreadsheets read UTF-8. The one writer for every export (pages and chat).
 */
export function writeCsv(rows: readonly (readonly (string | null | undefined)[])[]): string {
  const cell = (value: string | null | undefined) => {
    const plain = value ?? "";
    const safe = /^[\s]*[=+\-@]/.test(plain) ? `'${plain}` : plain;
    return `"${safe.replace(/"/g, '""')}"`;
  };
  return `﻿${rows.map((line) => line.map(cell).join(",")).join("\r\n")}`;
}

/** One Contacts row as exported, from the page's own contact record. */
export interface ContactExportRow {
  name: string | null;
  title: string | null;
  company: string | null;
  location: string | null;
  school: string | null;
  email: string | null;
  linkedinUrl: string | null;
  roles: readonly { title: string }[];
  tags: readonly string[];
  status: string | null;
  addedAt: string | null;
  lastContactedAt: string | null;
  lastRepliedAt: string | null;
}

/** The Contacts export columns, in order; the caller supplies the header words and status label. */
export function contactsCsv(
  people: readonly ContactExportRow[],
  header: readonly string[],
  statusLabel: (status: string | null) => string = (status) => status ?? "",
): string {
  return writeCsv([
    header,
    ...people.map((person) => [
      person.name,
      person.title,
      person.company,
      person.location,
      person.school,
      person.email,
      person.linkedinUrl,
      person.roles.map((role) => role.title).join("; "),
      person.tags.join("; "),
      statusLabel(person.status),
      person.addedAt?.slice(0, 10),
      person.lastContactedAt?.slice(0, 10),
      person.lastRepliedAt?.slice(0, 10),
    ]),
  ]);
}

/** The Contacts export's English header, for exports made from chat. */
export const CONTACTS_CSV_HEADER = [
  "Name",
  "Job title",
  "Company",
  "Location",
  "School",
  "Email",
  "LinkedIn",
  "Roles",
  "Tags",
  "Status",
  "Date added",
  "Last contacted",
  "Last replied",
] as const;

/** One person in a client hand-off file, as the recruiter edited it. */
export interface ClientHandoffExportRow {
  name: string | null;
  title: string | null;
  company: string | null;
  location: string | null;
  linkedinUrl: string | null;
  grade: string | null;
  whyRecommended: string | null;
  /** Current hard requirements with sourced confirmation, so a grade given before a requirement
   * changed is read beside what is confirmed now. */
  confirmed: readonly string[];
  toConfirm: readonly string[];
  notMet: readonly string[];
  /** False writes "Not checked" in To confirm, so an unknown never reads as clear. */
  requirementsChecked: boolean;
  evidenceDate: string | null;
}

/** The client hand-off columns, in order; the caller supplies the header words. */
export function clientHandoffCsv(
  people: readonly ClientHandoffExportRow[],
  header: readonly string[] = CLIENT_HANDOFF_CSV_HEADER,
  notChecked = "Not checked",
): string {
  return writeCsv([
    header,
    ...people.map((person) => [
      person.name,
      person.title,
      person.company,
      person.location,
      person.linkedinUrl,
      person.grade,
      person.whyRecommended,
      person.confirmed.join("; "),
      person.requirementsChecked ? person.toConfirm.join("; ") : notChecked,
      person.notMet.join("; "),
      person.evidenceDate?.slice(0, 10),
    ]),
  ]);
}

/** The client hand-off's English header, for exports made from chat. */
export const CLIENT_HANDOFF_CSV_HEADER = [
  "Name",
  "Current role",
  "Company",
  "Location",
  "LinkedIn",
  "Match grade",
  "Why recommended",
  "Confirmed",
  "To confirm",
  "Not met",
  "Evidence date",
] as const;
