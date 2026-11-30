import { fileURLToPath } from "node:url";
import { createCompiledCatalog, getCatalogs } from "@lingui/cli/api";
import { getConfig } from "@lingui/conf";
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
