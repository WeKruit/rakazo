import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";

const { expect } = createRequire(
  new URL("../../../packages/testkit/package.json", import.meta.url),
)("@playwright/test");

// A filed current résumé is marked in the list and opens the profile on it; otherwise the
// recruiter opens the person and then the Résumé tab.
export async function openCandidateMaterialProfile(page, displayName, { filed = false } = {}) {
  const main = page.getByRole("main");
  const direct = filed;
  await main
    .getByRole("button", { name: direct ? `Read ${displayName}'s résumé` : `View ${displayName}`, exact: true })
    .click();
  const panel = page.getByTestId("recruiting-detail-panel");
  await expect(panel.getByRole("heading", { name: displayName, exact: true })).toBeVisible();
  if (!direct)
    await panel
      .getByRole("navigation")
      .getByRole("button", { name: /^(Résumé|简历)$/ })
      .click();
  return panel;
}

export function candidateMaterialsRegion(page) {
  return page.getByTestId("recruiting-detail-panel").getByRole("region", {
    name: /^(Candidate-submitted materials|候选人提交的材料)$/,
  });
}

// Read the recruiter-visible values from their labelled list entries. Opening a submitted link
// would contact the candidate's site; only an archived attachment is downloaded from the app.
export async function readCandidateMaterialProfile(
  page,
  { resume, contact, portfolioUrl, subject },
) {
  const region = candidateMaterialsRegion(page);
  const item = (label) => region.getByRole("listitem").filter({ has: page.getByText(label) });
  const current = item(/^(Current résumé|当前简历)$/);
  const preferredLabel = /^(Preferred contact|首选联系方式)(?: · |$)/;
  const preferred = page.getByTestId("recruiting-detail-panel").getByRole("listitem").filter({ has: page.getByText(preferredLabel) });
  await expect(current).toHaveCount(1);
  await expect(preferred).toHaveCount(1);
  const value = preferred.getByText(contact.value, { exact: true });
  await expect(value).toBeVisible();
  const channel = (await preferred.getByText(preferredLabel).innerText())
    .split(" · ")
    .slice(1)
    .join(" · ");
  if (contact.channel) assert.equal(channel, contact.channel);
  if (subject) {
    await expect(current).toContainText(subject);
    await expect(preferred).toContainText(subject);
  }
  if (portfolioUrl) {
    const portfolio = item(/^(Portfolio|作品集)$/).getByRole("link", {
      name: portfolioUrl,
      exact: true,
    });
    await expect(portfolio).toBeVisible();
    await expect(portfolio).toHaveAttribute("href", portfolioUrl);
  }
  let observed;
  if (resume.url) {
    const link = current.getByRole("link", { name: resume.url, exact: true });
    await expect(link).toBeVisible();
    await expect(link).toHaveAttribute("href", resume.url);
    observed = { url: await link.getAttribute("href") };
  } else {
    const downloadButton = current.getByRole("button", { name: /^(Download |下载)/ });
    const [download] = await Promise.all([page.waitForEvent("download"), downloadButton.click()]);
    assert.equal(download.suggestedFilename(), resume.name);
    const bytes = await readFile(await download.path());
    assert.deepEqual(bytes, Buffer.from(resume.bytes));
    observed = {
      name: download.suggestedFilename(),
      bytes: bytes.length,
      sha256: createHash("sha256").update(bytes).digest("hex"),
    };
  }
  return {
    resume: observed,
    contact: { value: await value.innerText(), ...(channel ? { channel } : {}) },
    ...(portfolioUrl ? { portfolioUrl } : {}),
  };
}
