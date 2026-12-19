import { describe, expect, it } from "vitest";
import {
  CLIENT_HANDOFF_CSV_HEADER,
  CSV_MAX_BYTES,
  CSV_MAX_ROWS,
  clientHandoffCsv,
  parseCsv,
  writeCsv,
} from "./csv.js";

describe("parseCsv", () => {
  it("parses quoted fields, commas, escaped quotes and embedded newlines", () => {
    const r = parseCsv('name,note\n"Doe, Jane","says ""hi""\nline2"\nBob,\n');
    expect(r.header).toEqual(["name", "note"]);
    expect(r.rows).toEqual([
      ["Doe, Jane", 'says "hi"\nline2'],
      ["Bob", ""],
    ]);
    expect(r.truncated).toBe(false);
  });
  it("strips a UTF-8 BOM and handles CRLF", () => {
    const r = parseCsv("﻿a,b\r\n1,2\r\n3,4");
    expect(r.header).toEqual(["a", "b"]);
    expect(r.rows).toEqual([
      ["1", "2"],
      ["3", "4"],
    ]);
  });
  it("skips blank lines and returns empty for empty input", () => {
    expect(parseCsv("a\n\n1\n").rows).toEqual([["1"]]);
    expect(parseCsv("")).toEqual({ header: [], rows: [], rowCount: 0, truncated: false });
  });
  it("truncates at the row cap and reports it", () => {
    const text = `h\n${Array.from({ length: CSV_MAX_ROWS + 5 }, (_, i) => i).join("\n")}`;
    const r = parseCsv(text);
    expect(r.rows).toHaveLength(CSV_MAX_ROWS);
    expect(r.truncated).toBe(true);
  });
  it("truncates oversize text at the byte cap", () => {
    const row = `${"x".repeat(999)}\n`;
    const r = parseCsv(`h\n${row.repeat(CSV_MAX_BYTES / 1000 + 100)}`);
    expect(r.truncated).toBe(true);
    expect(r.rows.length).toBeLessThan(CSV_MAX_BYTES / 1000 + 100);
  });
});

describe("writeCsv", () => {
  it("writes a file parseCsv reads back, with formulas neutralised", () => {
    const file = writeCsv([
      ["Name", "Note"],
      ['Ada "A"', "=HYPERLINK(1)"],
      [null, "line\nbreak"],
    ]);
    expect(file.startsWith("\uFEFF")).toBe(true);
    expect(parseCsv(file).rows).toEqual([
      ['Ada "A"', "'=HYPERLINK(1)"],
      ["", "line\nbreak"],
    ]);
  });
});

describe("clientHandoffCsv", () => {
  it("writes the recruiter's reason and open requirements, leaving unknowns empty", () => {
    const csv = clientHandoffCsv([
      {
        name: "Ada Park",
        title: "Engineer",
        company: null,
        location: "Austin",
        linkedinUrl: "https://www.linkedin.com/in/ada",
        grade: "Strong",
        whyRecommended: "Built payments at scale",
        confirmed: ["Payments experience"],
        toConfirm: ["5+ years Go", "Mandarin"],
        notMet: ["Based in Austin"],
        requirementsChecked: true,
        evidenceDate: "2026-12-14T10:00:00.000Z",
      },
      {
        name: "Bo Li",
        title: null,
        company: null,
        location: null,
        linkedinUrl: null,
        grade: null,
        whyRecommended: null,
        confirmed: [],
        toConfirm: [],
        notMet: [],
        requirementsChecked: false,
        evidenceDate: null,
      },
    ]);
    const { header, rows } = parseCsv(csv);
    expect(header).toEqual([...CLIENT_HANDOFF_CSV_HEADER]);
    expect(rows[0]).toEqual([
      "Ada Park",
      "Engineer",
      "",
      "Austin",
      "https://www.linkedin.com/in/ada",
      "Strong",
      "Built payments at scale",
      "Payments experience",
      "5+ years Go; Mandarin",
      "Based in Austin",
      "2026-12-14",
    ]);
    expect(rows[1]).toEqual(["Bo Li", "", "", "", "", "", "", "", "Not checked", "", ""]);
  });
});
