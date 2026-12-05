import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

export function publishedRoundFile({ receipt, requestId, roleId, round, messages }) {
  assert.equal(receipt.requestId, requestId, "Publication must belong to the requested search");
  assert.equal(receipt.roleId, roleId);
  assert.equal(receipt.round, round);
  const shown = receipt.shownToRecruiter;
  assert.ok(shown?.messageId && shown.artifactId, "Missing original public message or CSV receipt");
  assert.equal(shown.roleId, roleId);
  const message = messages.find((item) => item.id === shown.messageId);
  assert.ok(message && message.role === "bot", "Missing the receipted public message");
  const files = message.blocks.filter(
    (block) => block.kind === "file" && block.artifactId === shown.artifactId,
  );
  assert.equal(files.length, 1, "The receipted file must be attached to that message");
  const [file] = files;
  assert.equal(file.mimeType, "text/csv");
  assert.ok(
    file.name === `calibration-round-${round}.csv` || file.name === `candidates-round-${round}.csv`,
  );
  return { message, file };
}

// The native bytes are archived before opening the preview. A browser failure leaves that original available.
export async function verifyPublishedRoundDownload({
  page,
  rpc,
  groupId,
  messages,
  receipt,
  roleId,
  requestId,
  round,
  directory,
  expectedNames,
}) {
  const { message, file } = publishedRoundFile({
    receipt,
    roleId,
    requestId,
    round,
    messages,
  });
  const artifact = await rpc("artifacts/get", {
    groupId,
    artifactId: file.artifactId,
  });
  assert.equal(artifact.id, file.artifactId);
  assert.equal(artifact.groupId, groupId);
  assert.equal(artifact.name, file.name);
  const original = Buffer.from(artifact.contentBase64, "base64");
  assert.ok(
    original.length > 0 && original.length === artifact.size && original.length === file.size,
  );
  await mkdir(directory, { recursive: true, mode: 0o700 });
  await writeFile(path.join(directory, "native-artifact.csv"), original, {
    mode: 0o600,
  });
  const evidence = {
    roleId,
    requestId,
    round,
    messageId: message.id,
    artifactId: file.artifactId,
    name: file.name,
    bytes: original.length,
    nativeSha256: sha256(original),
    publicRosterTextSha256: sha256(
      message.blocks
        .filter((b) => b.kind === "text")
        .map((b) => b.text)
        .join("\n"),
    ),
    browserSha256: null,
    downloadVerified: false,
  };
  const record = () =>
    writeFile(path.join(directory, "round-download.json"), JSON.stringify(evidence, null, 2), {
      mode: 0o600,
    });
  await record();
  assert.match(message.id, /^[a-zA-Z0-9_-]+$/);
  const card = page.locator(`[data-message-id="${message.id}"]`).last();
  const preview = card.getByText(file.name, { exact: true }).locator("xpath=ancestor::button[1]");
  await preview.scrollIntoViewIfNeeded({ timeout: 15_000 });
  assert.match(await preview.getAttribute("aria-label"), /^Preview /);
  await page.screenshot({ path: path.join(directory, "public-round.png") });
  await preview.click();
  const dialog = page.getByRole("dialog").last();
  await dialog.waitFor({ timeout: 10_000 });
  for (const name of expectedNames)
    await dialog.getByText(name, { exact: false }).first().waitFor({ timeout: 12_000 });
  await page.screenshot({ path: path.join(directory, "csv-preview.png") });
  await page.keyboard.press("Escape");
  const [download] = await Promise.all([
    page.waitForEvent("download", { timeout: 15_000 }),
    card.getByRole("button", { name: `Download ${file.name}`, exact: true }).click(),
  ]);
  assert.equal(download.suggestedFilename(), file.name);
  const destination = path.join(directory, "browser-download.csv");
  await download.saveAs(destination);
  await chmod(destination, 0o600);
  const downloaded = await readFile(destination);
  evidence.browserSha256 = sha256(downloaded);
  evidence.downloadVerified = original.equals(downloaded);
  await record();
  assert.ok(evidence.downloadVerified, "Downloaded bytes must match the original role attachment");
  return evidence;
}

// Run in a signed-in acceptance environment with the scope and original native publication receipt.
// node infra/acceptance/role-round-download.mjs <receipt-and-scope.json> <private-output-directory>
if (import.meta.main) {
  const [receiptPath, directory] = process.argv.slice(2);
  assert.ok(receiptPath && directory, "A scope/receipt file and evidence directory are required");
  const scope = JSON.parse(await readFile(receiptPath, "utf8"));
  assert.ok(Array.isArray(scope.expectedNames) && scope.expectedNames.length);
  const { client, messagesOf } = await import("./real-user-session.mjs");
  const { openUi, closeBrowser } = await import("./simulated-ui.mjs");
  const user = client();
  // This directly invoked acceptance CLI uses the same temporary login as the recruiter browser.
  const { RAKAZO_EMAIL: email, RAKAZO_PASSWORD: password, RAKAZO_ORIGIN: origin } = process.env;
  await user.auth(email, password);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const ui = await openUi({
    origin,
    email,
    password,
    cookie: user.cookie(),
    chinese: false,
    out: directory,
  });
  try {
    await ui.openChat(scope.groupId);
    const messages = await messagesOf(user.rpc, scope.groupId);
    const proof = await verifyPublishedRoundDownload({
      ...scope,
      messages,
      page: ui.page,
      rpc: user.rpc,
      directory,
    });
    console.log(
      JSON.stringify({
        verified: proof.downloadVerified,
        sha256: proof.browserSha256,
      }),
    );
  } finally {
    await ui.close();
    await closeBrowser();
  }
}
