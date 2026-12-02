import { readFile } from "node:fs/promises";
import { expect, it } from "vitest";
import { exclusionColumn } from "./recruiting-source-exclusions.js";

it("reads the chosen history member and leaves reference-only people outside exclusions", async () => {
  const archive = await readFile(
    new URL("./testing/fixtures/history-and-reference.zip", import.meta.url),
  );
  const source = { artifactId: "synthetic", member: "任意/history.csv", linkedinColumn: "Profile" };
  expect(await exclusionColumn(archive, "application/zip", source)).toEqual({
    candidateKeys: ["linkedin:/in/prior-0"],
    rows: 3,
    missingProfiles: 1,
  });
  await expect(
    exclusionColumn(archive, "application/zip", { ...source, member: "absent.csv" }),
  ).rejects.toThrow("exact path");
  await expect(
    exclusionColumn(archive, "application/zip", { ...source, linkedinColumn: "absent" }),
  ).rejects.toThrow("column");
});

it("reads every historical profile beyond a chat preview", async () => {
  const links = Array.from({ length: 583 }, (_, i) => `linkedin.com/in/prior-${i}`);
  const result = await exclusionColumn(
    Buffer.from(["Profile", ...links].join("\r\n")),
    "text/csv",
    { artifactId: "synthetic", linkedinColumn: "Profile" },
  );
  expect(result.candidateKeys).toHaveLength(583);
  expect(result.candidateKeys).toContain("linkedin:/in/prior-582");
});
