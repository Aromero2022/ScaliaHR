import path from "node:path";
import { defineConfig, devices } from "@playwright/test";

// D44: the e2e suite runs against the production image of the local stack
// (scripts/e2e.sh, after `npm run local:up`), with accounts that scripts/e2e-accounts.mjs
// creates and deletes. No retries: CI reruns the job once at most, and a
// retry here would hide a flaky test. No trace, video or automatic screenshot:
// they would record what the tests type; the closing screenshots are taken on
// purpose. Everything lands in e2e-artifacts, which CI uploads after scanning it.
const artifacts = process.env.E2E_ARTIFACTS_DIR ?? path.join(__dirname, "e2e-artifacts");
// PR 7i-2: a CI shard runs the files scripts/e2e-shard-plan.mjs gives it and names its blob report for its number
// (E2E_SHARD), which is how the e2e-report job knows which shard wrote it (scripts/e2e-shards.mjs check).
const shard = process.env.E2E_SHARD;
if (shard !== undefined && !/^[1-9][0-9]*$/.test(shard)) throw new Error(`E2E_SHARD must be the shard's number, not "${shard}"`);

export default defineConfig({
  testDir: "__tests__/e2e",
  outputDir: path.join(artifacts, "results"),
  fullyParallel: false,
  forbidOnly: !!process.env.CI,
  retries: 0,
  workers: 1,
  // "list" in the log; the HTML report is a file for the job's artifact and never opens a server.
  // D72: a CI shard (E2E_BLOB_REPORT=1) writes a blob report instead; the e2e-report job
  // merges every shard's blob into the one HTML report.
  reporter:
    process.env.E2E_BLOB_REPORT === "1"
      ? [["list"], ["blob", { outputDir: path.join(artifacts, "blob"), ...(shard ? { fileName: `report-${shard}.zip` } : {}) }]]
      : [["list"], ["html", { open: "never", outputFolder: path.join(artifacts, "report") }]],
  globalTeardown: "./__tests__/e2e/support/axe-summary.ts",
  use: {
    baseURL: process.env.E2E_BASE_URL ?? "http://localhost:3000",
    locale: "es-MX",
    timezoneId: "America/Mexico_City",
    trace: "off",
    video: "off",
    screenshot: "off",
  },
  projects: [
    {
      name: "login",
      testMatch: /login\.setup\.ts/,
      use: { ...devices["Desktop Chrome"], launchOptions: { executablePath: process.env.PLAYWRIGHT_CHROMIUM_PATH ?? undefined } },
    },
    {
      name: "chromium",
      dependencies: ["login"],
      use: { ...devices["Desktop Chrome"], launchOptions: { executablePath: process.env.PLAYWRIGHT_CHROMIUM_PATH ?? undefined } },
    },
  ],
});
