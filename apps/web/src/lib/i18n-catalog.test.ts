import { fileURLToPath } from "node:url";
import { createCompiledCatalog, getCatalogs } from "@lingui/cli/api";
import { getConfig } from "@lingui/conf";
import { namesSupplier } from "@rakazo/core";
import { expect, it } from "vitest";

// One check for the shipped catalogs: every locale has every source message and compiles.
it("compiles every catalog in every locale with no missing keys", async () => {
  const config = getConfig({
    configPath: fileURLToPath(new URL("../../lingui.config.ts", import.meta.url)),
  });
  const catalogs = await getCatalogs(config);
  expect(catalogs.length).toBeGreaterThan(0);
  for (const catalog of catalogs) {
    const sourceIds = Object.keys((await catalog.read(config.sourceLocale!)) ?? {});
    expect(sourceIds.length).toBeGreaterThan(0);
    for (const locale of config.locales) {
      const entries = (await catalog.read(locale)) ?? {};
      const missing = sourceIds.filter((id) => !(id in entries));
      expect(missing, `${catalog.path} ${locale} missing keys`).toEqual([]);
      const { messages } = await catalog.getTranslations(locale, config);
      const compiled = createCompiledCatalog(locale, messages, { namespace: "json", strict: true });
      expect(compiled.errors, `${catalog.path} ${locale}`).toEqual([]);
    }
  }
});

// A recruiter sends messages; campaigns, sequences, leads and suppliers stay out of their words.
it("keeps campaign and supplier words out of recruiter-facing text", async () => {
  const config = getConfig({
    configPath: fileURLToPath(new URL("../../lingui.config.ts", import.meta.url)),
  });
  const recruiterFacing = (origin: string) =>
    /^src\/(pages\/recruiting\/|pages\/Recruiting|pages\/shell\/(Recruiting|useShellRecruiting)|components\/AskCard)/.test(
      origin,
    );
  const forbidden = /campaign|sequence|\bleads?\b|provider|enrol|序列|线索/i;
  const found: string[] = [];
  for (const catalog of await getCatalogs(config)) {
    const english = (await catalog.read("en")) ?? {};
    const chinese = (await catalog.read("zh-CN")) ?? {};
    for (const [id, entry] of Object.entries(english)) {
      if (!entry.origin?.some(([file]) => recruiterFacing(file))) continue;
      const shown = [entry.message ?? id, chinese[id]?.translation ?? ""]
        .join("\n")
        .replace(/\{[^}]*\}/g, "");
      if (forbidden.test(shown) || namesSupplier(shown)) found.push(shown);
    }
  }
  expect(found).toEqual([]);
});
