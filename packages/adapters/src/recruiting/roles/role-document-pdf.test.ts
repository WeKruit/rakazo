import { execFileSync } from "node:child_process";
import { extractDocumentText } from "@rakazo/core/node/document-text";
import { expect, it } from "vitest";
import { renderRoleDocumentPdf } from "./role-document-pdf.js";

it("renders the selected public draft as paginated searchable text, including CJK and literal markup", async () => {
  const text = [
    "Platform Engineer",
    "公开职位",
    '<img src="file:///etc/passwd">',
    ...Array.from({ length: 125 }, (_, i) => `Professional experience ${i + 1}`),
  ].join("\n");
  const bytes = await renderRoleDocumentPdf(text, "text");
  expect(Buffer.from(bytes).subarray(0, 5).toString()).toBe("%PDF-");
  expect(execFileSync("pdfinfo", ["-"], { input: bytes, encoding: "utf8" })).toMatch(
    /Page size:\s+612 x 792 pts/,
  );
  const layout = execFileSync("pdftotext", ["-bbox", "-", "-"], { input: bytes, encoding: "utf8" });
  const left = Number(layout.match(/<word xMin="([\d.]+)"[^>]+>Platform</)?.[1]);
  expect(left).toBeGreaterThan(38.5);
  expect(left).toBeLessThan(40.8);
  const extracted = await extractDocumentText(bytes, "application/pdf");
  expect(extracted).toContain("公开职位");
  expect(extracted).toContain('<img src="file:///etc/passwd">');
  expect(extracted).toContain("Professional experience 125");
  expect(extracted).not.toContain("root:x:");
}, 60000);

it("renders the selected Markdown headings, emphasis and lists without executing or fetching source markup", async () => {
  const pdf = await renderRoleDocumentPdf(
    "# Platform Engineer\n\n## Requirements\n\n- **Production** Kubernetes\n- Fluent English\n\n![public label](file:///etc/passwd)",
  );
  const text = await extractDocumentText(pdf, "application/pdf");
  expect(text).toContain("Platform Engineer");
  expect(text).toContain("Production Kubernetes");
  expect(text).toContain("public label");
  expect(text).not.toMatch(/#|\*\*|file:\/\/|root:x:/);
}, 60000);
