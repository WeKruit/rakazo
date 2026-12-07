import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { createWebProvider } from "../../../packages/adapters/src/web/web-provider-factory.ts";
import { webFetchFromTool } from "../../../packages/adapters/src/web/web-tools.ts";
import { candidatePublicDocuments } from "./candidate-public-documents.mjs";

test("the role reads the same registered candidate original as the recruiter, while unavailable links stay unavailable", async () => {
  const service = candidatePublicDocuments();
  const url = "https://resume.example.test/finalist.txt";
  const text = "Publicly shared résumé\nMaintained production clusters.";
  const sha256 = createHash("sha256").update(text).digest("hex");
  service.register([{ url, text }]);
  assert.throws(() => service.register([{ url, text: "Other candidate" }]));
  const ctx = { runId: "role-run", botId: "role-bot", signal: new AbortController().signal };
  const restricted = createWebProvider("keyless-http", {
    resolveHostname: async () => [{ address: "203.0.113.22", family: 4 }],
    fetch: async () => new Response(null, { status: 403 }),
    pageReader: undefined,
  });
  const web = service.web(createWebProvider, restricted);
  const fetchAsRole = url => webFetchFromTool(web, ctx, { url });
  const recruiter = await service.response(url, "GET").text();
  assert.equal(recruiter, text);
  assert.deepEqual(service.reads(url), []);
  const read = await fetchAsRole(url);
  assert.equal(read.url, url);
  assert.match(read.text, /Maintained production clusters/);
  assert.equal(read.truncated, false);
  const [receipt] = service.reads(url);
  assert.equal(receipt.runId, ctx.runId);
  assert.equal(receipt.botId, ctx.botId);
  assert.equal(receipt.sha256, sha256);
  assert.equal(receipt.textSha256, createHash("sha256").update(read.text).digest("hex"));
  const withdrawn = "https://resume.example.test/withdrawn.txt";
  assert.equal(service.response(withdrawn, "GET").status, 404);
  assert.match((await fetchAsRole(withdrawn)).error, /404/);
  assert.deepEqual(service.reads(withdrawn), []);
  assert.match((await fetchAsRole("https://drive.example.test/private")).error, /403/);
  assert.match((await fetchAsRole("http://127.0.0.1/")).error, /private|not allowed|blocked/i);
  assert.match((await fetchAsRole("https://user@resume.example.test/finalist.txt")).error, /credentials/);
  assert.equal(service.reads(url).length, 1);
});
