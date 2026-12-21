import { defineConfig } from "@playwright/test";
import base from "./playwright.config";

const port = Number(process.env.WEB_PORT ?? 5199);
// These actual-app route checks use a fixed build, so unrelated edits cannot reload a test mid-action.
const outDir = "../../test-report/e2e/recruiting-web-build";
export default defineConfig({
  ...base,
  testMatch: [
    "recruiting-global.spec.ts",
    "recruiting-navigation.spec.ts",
    "interview-calendar-layout.spec.ts",
    "recruiting-app-routes.spec.ts",
    "recruiting-emails.spec.ts",
    "recruiting-search-focus.spec.ts",
    "mail-reply-cards.spec.ts",
    "sender-confirmation-cards.spec.ts",
    "recruiting-mobile-directory.spec.ts",
  ],
  workers: 1,
  outputDir:
    process.env.PLAYWRIGHT_OUTPUT_DIR ??
    `../../test-report/e2e/${process.env.RAKAZO_RUN_ID ?? "local"}/global-routes-w${process.env.TEST_WORKER_INDEX ?? "0"}`,
  webServer: {
    command: `pnpm build --outDir ${outDir} --emptyOutDir && pnpm exec vite preview --outDir ${outDir} --port ${port} --host 127.0.0.1`,
    env: { SCREEN_PROXY_SECRET: "offline-recruiting-screen-proxy-secret-32chars" },
    url: `http://127.0.0.1:${port}`,
    reuseExistingServer: false,
    timeout: 180000,
  },
});
