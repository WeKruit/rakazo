import assert from "node:assert/strict";
import test from "node:test";
import { bootstrapI18n, getActiveUiLocale, getSpeechLocale, t } from "./i18n";

test("mobile stays English and preserves mixed-language content", async () => {
  process.env.EXPO_PUBLIC_DEFAULT_UI_LOCALE = "zh-CN";
  assert.equal(await bootstrapI18n(), "en");
  assert.equal(getActiveUiLocale(), "en");
  assert.equal(getSpeechLocale(), "zh-CN");
  assert.equal(t("Settings"), "Settings");
  assert.equal(t("Hello {name}", { name: "Avery 王" }), "Hello Avery 王");
});
