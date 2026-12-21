// @vitest-environment jsdom
import { expect, it, vi } from "vitest";
import { bootstrapI18n, i18n } from "./i18n";

it("keeps English despite a saved locale, browser language and environment default", async () => {
  vi.stubGlobal("navigator", { language: "ko-KR" });
  vi.stubEnv("VITE_DEFAULT_UI_LOCALE", "fr");
  localStorage.setItem("rakazo.uiLocale", "zh-CN");
  try {
    expect(await bootstrapI18n()).toBe("en");
    expect(i18n.locale).toBe("en");
    expect(document.documentElement.lang).toBe("en");
    expect(document.documentElement.dir).toBe("ltr");
    expect(localStorage.getItem("rakazo.uiLocale")).toBe("zh-CN");
  } finally {
    localStorage.clear();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  }
});
