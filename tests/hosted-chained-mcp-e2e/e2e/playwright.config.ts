import { defineConfig } from "@playwright/test";

export default defineConfig({
  testDir: ".",
  timeout: 60000,
  retries: 0,
  workers: 1,
  use: {
    // CI sets PW_CHANNEL=chrome to use the runner image's Google Chrome
    // instead of downloading Playwright's pinned build (whose --with-deps apt
    // install was slow and flaky). Unset locally → Playwright's own Chromium.
    channel: process.env.PW_CHANNEL || undefined,
    ignoreHTTPSErrors: true,
    trace: "on-first-retry",
    screenshot: "only-on-failure",
    launchOptions: {
      args: ["--ignore-certificate-errors"],
      slowMo: process.env.SLOW_MO ? Number(process.env.SLOW_MO) : 0,
    },
  },
  projects: [
    {
      name: "chained-e2e",
      testMatch: "**/*.test.ts",
    },
  ],
});
