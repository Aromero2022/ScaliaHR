// D72: the e2e-report job's reporter for `playwright merge-reports`. By then the
// shards' axe-results.jsonl are joined in $E2E_ARTIFACTS_DIR/axe; this writes
// axe-report.json and axe-summary.md from all of them, as the globalTeardown of
// a whole run does (axe-summary.ts), so the merged artifact holds one axe report.
import type { Reporter } from "@playwright/test/reporter";
import axeSummary from "./axe-summary";

export default class AxeSummaryReporter implements Reporter {
  async onEnd(): Promise<void> {
    await axeSummary();
  }

  printsToStdio(): boolean {
    return false;
  }
}
