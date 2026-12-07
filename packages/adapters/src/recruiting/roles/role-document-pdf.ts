import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { ATTACHMENT_MAX_BYTES } from "@rakazo/contracts";
import { documentMarkdownHtml, escapeDocumentText } from "@rakazo/core/document-markdown";

const run = promisify(execFile);

/** Print only the selected message text. The caller cannot supply markup, CSS, a URL or a path. */
export async function renderRoleDocumentPdf(
  text: string,
  sourceFormat: "markdown" | "text" = "markdown",
): Promise<Buffer> {
  if (!text.trim() || Buffer.byteLength(text) > 100_000)
    throw new Error("Select a nonempty role draft of up to 100 KB.");
  const body =
    sourceFormat === "text"
      ? `<div class="plain">${escapeDocumentText(text)}</div>`
      : documentMarkdownHtml(text);
  const html = `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'"><style>
    @page { size: Letter; margin: 0.55in }
    body { margin: 0; color: #282522; background: white; font: 11pt/1.45 Inter, Helvetica, "Liberation Sans", "Noto Sans CJK SC", sans-serif; }
    article { border-top: 3px solid #b75c42; padding-top: .12in; overflow-wrap: anywhere; orphans: 3; widows: 3; }
    .plain, pre { white-space: pre-wrap } .plain::first-line { font-size: 17pt; font-weight: 600 }
    h1,h2,h3 { color: #332820; break-after: avoid } h1 { font-size: 21pt; margin: 0 0 .15in } h2 { font-size: 15pt }
    p { margin: 0 0 .11in } ul,ol { margin: .06in 0 .13in; padding-left: .25in }
    table { border-collapse: collapse } th,td { padding: 4px 7px; border: 1px solid #ccc }
  </style></head><body><article>${body}</article></body></html>`;
  const dir = await mkdtemp(join(tmpdir(), "rakazo-role-pdf-"));
  const source = join(dir, "document.html");
  const output = join(dir, "document.pdf");
  const browser =
    process.platform === "darwin"
      ? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
      : existsSync("/usr/bin/chromium")
        ? "/usr/bin/chromium"
        : "/usr/bin/google-chrome";
  try {
    await writeFile(source, html, { mode: 0o600 });
    await run(
      browser,
      [
        "--headless",
        // Production containers drop all capabilities and forbid new privileges. This
        // print job accepts structural markup only. CSP blocks scripts and resources and the
        // isolated profile sends any network requests to a closed loopback port.
        ...(process.platform === "linux" ? ["--no-sandbox"] : []),
        "--disable-gpu",
        "--disable-dev-shm-usage",
        "--disable-background-networking",
        "--disable-component-update",
        "--disable-sync",
        "--no-first-run",
        "--no-default-browser-check",
        "--proxy-server=http://127.0.0.1:9",
        "--proxy-bypass-list=<-loopback>",
        "--host-resolver-rules=MAP * ~NOTFOUND",
        "--no-pdf-header-footer",
        `--user-data-dir=${join(dir, "profile")}`,
        `--print-to-pdf=${output}`,
        pathToFileURL(source).href,
      ],
      { timeout: 45000, killSignal: "SIGKILL", maxBuffer: 1024 * 1024 },
    );
    const bytes = await readFile(output);
    if (bytes.length > ATTACHMENT_MAX_BYTES || !bytes.subarray(0, 5).equals(Buffer.from("%PDF-")))
      throw new Error("Invalid rendered file");
    return bytes;
  } catch {
    throw new Error("The role PDF could not be rendered. The selected draft remains available.");
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 2 });
  }
}
