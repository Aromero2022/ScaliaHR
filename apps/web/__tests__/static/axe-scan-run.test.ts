import { mkdtempSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Page } from "@playwright/test";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { axeResultsFile, expectNoWcagViolations, wcagViolations } from "../e2e/support/axe";

/**
 * D44 (PR 7i-2): what a scan does with axe's answer. axe-walk-coverage.test.ts reads the policy in the source; here
 * the scan is run with a stand-in for axe: it asks for the five WCAG tags and best-practice and nothing else, returns
 * a line for each WCAG rule that fails and none for a best-practice one, and writes the scan's record.
 */
const axe = vi.hoisted(() => ({ calls: [] as [string, unknown][], violations: [] as unknown[], dir: "" }));

vi.mock("@axe-core/playwright", () => ({
  default: class {
    constructor(options: unknown) {
      axe.calls.push(["new", Object.keys(options as object)]);
      // Any other method of the builder (a rule disabled, an element left out) is recorded and fails the test.
      const builder: object = new Proxy(
        {},
        {
          get: (_target, key) =>
            key === "analyze"
              ? async () => ({ violations: axe.violations, passes: [{}, {}], incomplete: [], testEngine: { version: "stand-in" } })
              : (...args: unknown[]) => {
                  axe.calls.push([String(key), args]);
                  return builder;
                },
        },
      );
      return builder;
    }
  },
}));
vi.mock("../e2e/support/env", () => ({ artifactsDir: () => axe.dir }));

const rule = (id: string, tags: string[]) => ({ id, impact: "serious", tags, help: id, helpUrl: "", nodes: [{ target: [".card", "p"], failureSummary: "" }] });
const page = {
  waitForFunction: async () => undefined,
  evaluate: async () => "light",
  viewportSize: () => ({ width: 360, height: 800 }),
  url: () => "http://localhost:3000/dashboard",
} as unknown as Page;

describe("a scan with axe (D44, PR 7i-2)", () => {
  beforeEach(() => {
    Object.assign(axe, { calls: [], violations: [], dir: mkdtempSync(path.join(os.tmpdir(), "axe-scan-")) });
  });

  it("asks axe for the five WCAG tags and best-practice, with no rule disabled and nothing left out", async () => {
    expect(await wcagViolations(page, "a clean page")).toEqual([]);
    expect(axe.calls).toEqual([
      ["new", ["page"]],
      ["withTags", [["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa", "best-practice"]]],
    ]);
  });

  it("returns a line for each WCAG rule that fails, none for a best-practice one, and writes the record", async () => {
    axe.violations = [rule("color-contrast", ["wcag2aa"]), rule("region", ["best-practice"]), rule("target-size", ["wcag22aa"])];
    expect(await wcagViolations(page, "a page with failures")).toEqual(["color-contrast (serious): .card p", "target-size (serious): .card p"]);
    const record = JSON.parse(readFileSync(axeResultsFile(), "utf8").trim());
    expect(record).toMatchObject({ scan: "a page with failures", path: "/dashboard", theme: "light", width: 360, passes: 2 });
    expect(record.violations.map((v: { id: string }) => v.id)).toEqual(["color-contrast", "target-size"]);
    expect(record.bestPractice.map((v: { id: string }) => v.id)).toEqual(["region"]);
  });

  it("fails on a WCAG violation and not on a best-practice finding alone", async () => {
    axe.violations = [rule("region", ["best-practice"])];
    await expect(expectNoWcagViolations(page, "best practice only")).resolves.toBeUndefined();
    axe.violations = [rule("color-contrast", ["wcag2aa"])];
    await expect(expectNoWcagViolations(page, "a failure")).rejects.toThrow("color-contrast (serious): .card p");
  });
});
