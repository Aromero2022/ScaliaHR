import { afterAll, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { parse } from "yaml";
import { ACCEPTED_FILE, NPM_AUDIT_TIMEOUT_MS, auditReport, compareAudit, parseAccepted, parseAudit, runNpmAudit } from "../../../../scripts/check-npm-audit.mjs";

/**
 * D33, note of 2026-12-29: scripts/check-npm-audit.mjs compares npm audit with
 * the list of accepted findings (.github/npm-audit-accepted.json). It fails on
 * a high or critical finding or advisory outside the list, on an entry that no
 * longer applies, on a review date that has passed, on a package npm audit
 * rates higher than its entry, and whenever npm audit
 * fails or prints something the script does not understand. These tests use
 * made-up npm audit outputs; none of them asks the registry.
 */

const REPO = path.resolve(__dirname, "../../../..");
const SCRIPT = path.join(REPO, "scripts/check-npm-audit.mjs");
const TODAY = "2026-12-29";

const dirs: string[] = [];
afterAll(() => dirs.forEach((dir) => rmSync(dir, { recursive: true, force: true })));
function tempDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "npm-audit-"));
  dirs.push(dir);
  return dir;
}

type Severity = "info" | "low" | "moderate" | "high" | "critical";
interface Advisory {
  id: string;
  severity: Severity;
}
interface Finding {
  name: string;
  severity: Severity;
  advisories?: Advisory[];
  via?: string[];
}

const id = (n: number) => `GHSA-aaaa-bbbb-${String(n).padStart(4, "0")}`;

/** An `npm audit --json` report, version 2, shaped like npm 10's. */
function audit(findings: Finding[]): Record<string, unknown> {
  const count = (severity: Severity) => findings.filter((finding) => finding.severity === severity).length;
  return {
    auditReportVersion: 2,
    vulnerabilities: Object.fromEntries(
      findings.map((finding) => [
        finding.name,
        {
          name: finding.name,
          severity: finding.severity,
          isDirect: false,
          via: [
            ...(finding.advisories ?? []).map((advisory) => ({
              source: 1,
              name: finding.name,
              dependency: finding.name,
              title: `${finding.name} does something bad`,
              url: `https://github.com/advisories/${advisory.id}`,
              severity: advisory.severity,
              range: "<2.0.0",
            })),
            ...(finding.via ?? []),
          ],
          effects: [],
          range: "<2.0.0",
          nodes: [`node_modules/${finding.name}`],
          fixAvailable: false,
        },
      ]),
    ),
    metadata: {
      vulnerabilities: { info: count("info"), low: count("low"), moderate: count("moderate"), high: count("high"), critical: count("critical"), total: findings.length },
      dependencies: { prod: 1, dev: 0, optional: 0, peer: 0, peerOptional: 0, total: 1 },
    },
  };
}

// The date is far away because the script compares it with the clock of the run: these tests must not expire.
const entry = (name: string, advisories: string[], reviewBy = "9999-12-31", severity: Severity = name === "cacache" ? "high" : "critical") => ({
  package: name,
  severity,
  advisories,
  workspace: "mobile",
  reason: "Only the Expo tooling uses it.",
  phase: "Before Phase 23",
  reviewBy,
});
const accepted = (...entries: ReturnType<typeof entry>[]) => JSON.stringify({ entries });

const TAR: Finding = { name: "tar", severity: "critical", advisories: [{ id: id(1), severity: "critical" }, { id: id(2), severity: "moderate" }] };
const CACACHE: Finding = { name: "cacache", severity: "high", via: ["tar"] };
const LISTED = accepted(entry("tar", [id(1), id(2)]), entry("cacache", []));

const compare = (findings: Finding[], list: string, today = TODAY) => compareAudit(parseAudit(JSON.stringify(audit(findings))), parseAccepted(list), today);

describe("compareAudit", () => {
  it("passes when every finding and advisory is on the list", () => {
    expect(compare([TAR, CACACHE], LISTED)).toEqual({ problems: [], notes: [] });
  });

  it("passes with no findings and an empty list", () => {
    expect(compare([], accepted())).toEqual({ problems: [], notes: [] });
  });

  it.each(["high", "critical"] as const)("fails on a new %s finding", (severity) => {
    const { problems, notes } = compare([TAR, CACACHE, { name: "node-forge", severity, advisories: [{ id: id(9), severity }] }], LISTED);
    expect(problems).toEqual([`node-forge: ${severity} finding that is not on the accepted list (${id(9)})`]);
    expect(notes).toEqual([]);
  });

  it("fails on a new high finding that only depends on another finding", () => {
    expect(compare([TAR, CACACHE, { name: "@expo/cli", severity: "high", via: ["tar"] }], LISTED).problems).toEqual([
      "@expo/cli: high finding that is not on the accepted list (it depends on another finding)",
    ]);
  });

  it.each(["high", "critical"] as const)("fails on a new %s advisory against a listed package", (severity) => {
    const tar: Finding = { ...TAR, advisories: [...(TAR.advisories ?? []), { id: id(3), severity }] };
    expect(compare([tar, CACACHE], LISTED).problems).toEqual([`tar: ${severity} advisory ${id(3)} is not on the accepted list (tar does something bad)`]);
  });

  it("fails on a new high advisory against a listed package that had none of its own", () => {
    const cacache: Finding = { ...CACACHE, advisories: [{ id: id(5), severity: "high" }] };
    expect(compare([TAR, cacache], LISTED).problems).toEqual([`cacache: high advisory ${id(5)} is not on the accepted list (cacache does something bad)`]);
  });

  it("fails when npm audit rates a listed package higher than its entry, with every advisory on the list", () => {
    const semver: Finding = { name: "semver", severity: "moderate", advisories: [{ id: id(7), severity: "moderate" }] };
    const list = accepted(entry("semver", [id(7)], "9999-12-31", "moderate"));
    expect(compare([semver], list)).toEqual({ problems: [], notes: [] });
    for (const severity of ["high", "critical"] as const) {
      const rated: Finding = { name: "semver", severity, advisories: [{ id: id(7), severity }] };
      expect(compare([rated], list).problems).toEqual([`semver: npm audit now rates it ${severity} and its entry was accepted as moderate; look at the entry again`]);
    }
    // Rated lower than accepted: nothing to look at.
    expect(compare([{ name: "semver", severity: "low", advisories: [{ id: id(7), severity: "low" }] }], list).problems).toEqual([]);
  });

  it.each(["moderate", "low", "info"] as const)("reports a new %s finding and does not fail", (severity) => {
    const { problems, notes } = compare([TAR, CACACHE, { name: "semver", severity, advisories: [{ id: id(7), severity }] }], LISTED);
    expect(problems).toEqual([]);
    expect(notes).toEqual([`semver: ${severity} finding that is not on the accepted list (${id(7)})`]);
  });

  it("reports a new moderate advisory against a listed package and does not fail", () => {
    const tar: Finding = { ...TAR, advisories: [...(TAR.advisories ?? []), { id: id(4), severity: "moderate" }] };
    const { problems, notes } = compare([tar, CACACHE], LISTED);
    expect(problems).toEqual([]);
    expect(notes).toEqual([`tar: moderate advisory ${id(4)} is not on the accepted list (tar does something bad)`]);
  });

  it("fails on an entry npm audit no longer reports, whatever its severity was", () => {
    expect(compare([TAR], LISTED).problems).toEqual(["cacache: npm audit no longer reports it; delete its entry from the accepted list"]);
    expect(compare([], LISTED).problems).toHaveLength(2);
  });

  it("fails on an advisory of an entry that npm audit no longer reports", () => {
    const tar: Finding = { ...TAR, advisories: [{ id: id(1), severity: "critical" }] };
    expect(compare([tar, CACACHE], LISTED).problems).toEqual([`tar: npm audit no longer reports ${id(2)}; delete it from the entry`]);
  });

  it("fails the day after the review date of an entry, and not on the date itself", () => {
    const list = accepted(entry("tar", [id(1), id(2)], "2026-12-29"), entry("cacache", [], "2027-03-29"));
    expect(compare([TAR, CACACHE], list, "2026-12-28").problems).toEqual([]);
    expect(compare([TAR, CACACHE], list, "2026-12-29").problems).toEqual([]);
    expect(compare([TAR, CACACHE], list, "2026-12-30").problems).toEqual(["tar: its review date, 2026-12-29, has passed; look at the entry again and set a new date"]);
    expect(compare([TAR, CACACHE], list, "2027-03-30").problems).toHaveLength(2);
  });

  it("refuses a day that is not a date", () => {
    expect(() => compare([TAR, CACACHE], LISTED, "29/12/2026")).toThrow(/not a date/);
  });
});

describe("parseAudit: an output it does not understand is an error, never zero findings", () => {
  const broken = (change: (report: Record<string, any>) => void) => {
    const report = audit([TAR, CACACHE]) as Record<string, any>;
    change(report);
    return JSON.stringify(report);
  };

  it("reads the findings and their own advisories", () => {
    expect(parseAudit(JSON.stringify(audit([TAR, CACACHE])))).toEqual([
      { name: "tar", severity: "critical", advisories: [{ id: id(1), severity: "critical", title: "tar does something bad" }, { id: id(2), severity: "moderate", title: "tar does something bad" }] },
      { name: "cacache", severity: "high", advisories: [] },
    ]);
  });

  it.each([
    ["an empty output", "", /did not print JSON/],
    ["text that is not JSON", "npm error code ENOLOCK", /did not print JSON/],
    ["JSON cut short", JSON.stringify(audit([TAR])).slice(0, 80), /did not print JSON/],
    ["a JSON array", "[]", /not an object/],
    ["null", "null", /not an object/],
    ["npm's error object", JSON.stringify({ error: { code: "ENOLOCK", summary: "This command requires an existing lockfile." } }), /reported an error: This command requires an existing lockfile/],
    ["an error text next to a report", broken((r) => (r.error = "registry down")), /reported an error: registry down/],
    ["an empty object", "{}", /report version undefined/],
    ["another report version", broken((r) => (r.auditReportVersion = 3)), /report version 3/],
    ["no vulnerabilities", broken((r) => delete r.vulnerabilities), /no "vulnerabilities" object/],
    ["vulnerabilities as a list", broken((r) => (r.vulnerabilities = [])), /no "vulnerabilities" object/],
    ["no totals", broken((r) => delete r.metadata), /no "metadata.vulnerabilities" totals/],
    ["a total that counts more than it lists", broken((r) => (r.metadata.vulnerabilities.high = 4)), /counts 4 high findings and lists 1/],
    ["a grand total that counts more than it lists", broken((r) => (r.metadata.vulnerabilities.total = 9)), /counts 9 findings and lists 2/],
    ["a missing total", broken((r) => delete r.metadata.vulnerabilities.critical), /counts undefined critical findings and lists 1/],
    ["a severity it does not know", broken((r) => (r.vulnerabilities.tar.severity = "severe")), /"tar" has the severity "severe"/],
    ["a finding under another name", broken((r) => (r.vulnerabilities.tar.name = "rat")), /"tar" is not an object with that name/],
    ["a finding that is not an object", broken((r) => (r.vulnerabilities.tar = "critical")), /"tar" is not an object with that name/],
    ["a finding without via", broken((r) => delete r.vulnerabilities.tar.via), /"tar" does not say what it comes from/],
    ["a finding with an empty via", broken((r) => (r.vulnerabilities.cacache.via = [])), /"cacache" does not say what it comes from/],
    ["an advisory without a URL", broken((r) => delete r.vulnerabilities.tar.via[0].url), /"tar" has an advisory without a GitHub advisory URL/],
    ["an advisory with another URL", broken((r) => (r.vulnerabilities.tar.via[0].url = "https://example.com/GHSA-aaaa-bbbb-0001")), /"tar" has an advisory without a GitHub advisory URL/],
    ["an advisory with a severity it does not know", broken((r) => (r.vulnerabilities.tar.via[0].severity = "HIGH")), /of "tar" has the severity "HIGH"/],
    ["a via that is neither a name nor an advisory", broken((r) => (r.vulnerabilities.cacache.via = [7])), /"cacache" has an advisory without a GitHub advisory URL/],
  ])("throws on %s", (_name, text, message) => {
    expect(() => parseAudit(text)).toThrow(message);
  });
});

describe("parseAccepted: an entry carries its advisories, package, workspace, reason, phase and review date", () => {
  const withEntry = (change: (e: Record<string, any>) => void) => {
    const e: Record<string, any> = entry("tar", [id(1)]);
    change(e);
    return JSON.stringify({ entries: [e] });
  };

  it("reads a complete list", () => {
    expect(parseAccepted(LISTED)).toEqual([entry("tar", [id(1), id(2)]), entry("cacache", [])]);
  });

  it.each([
    ["text that is not JSON", "entries:", /not JSON/],
    ["a bare list", "[]", /not an object with only "entries"/],
    ["no entries", "{}", /not an object with only "entries"/],
    ["another top-level field", JSON.stringify({ entries: [], ignore: ["tar"] }), /not an object with only "entries"/],
    ["an entry that is a string", JSON.stringify({ entries: ["tar"] }), /entry 1 of the accepted list is not an object/],
    ["no package", withEntry((e) => delete e.package), /has no "package"/],
    ["no severity", withEntry((e) => delete e.severity), /\("tar"\) needs "severity"/],
    ["a severity it does not know", withEntry((e) => (e.severity = "severe")), /\("tar"\) needs "severity"/],
    ["no advisories", withEntry((e) => delete e.advisories), /\("tar"\) needs "advisories"/],
    ["an advisory that is not a GHSA id", withEntry((e) => (e.advisories = ["CVE-2026-1"])), /needs "advisories"/],
    ["an advisory written twice", withEntry((e) => (e.advisories = [id(1), id(1)])), /repeats an advisory/],
    ["no workspace", withEntry((e) => delete e.workspace), /has no "workspace"/],
    ["an empty reason", withEntry((e) => (e.reason = "  ")), /has no "reason"/],
    ["no phase", withEntry((e) => delete e.phase), /has no "phase"/],
    ["no review date", withEntry((e) => delete e.reviewBy), /needs "reviewBy" as a date/],
    ["a review date in another format", withEntry((e) => (e.reviewBy = "29/03/2027")), /needs "reviewBy" as a date/],
    ["a review date that does not exist", withEntry((e) => (e.reviewBy = "2027-02-30")), /needs "reviewBy" as a date/],
    ["a review date in month 13", withEntry((e) => (e.reviewBy = "2027-13-01")), /\("tar"\) needs "reviewBy" as a date/],
    ["a field it does not know", withEntry((e) => (e.ignoreUntil = "2099-01-01")), /unknown field "ignoreUntil"/],
    ["a package listed twice", accepted(entry("tar", [id(1)]), entry("tar", [id(2)])), /entry 2 of the accepted list \("tar"\) repeats a package/],
  ])("throws on %s", (_name, text, message) => {
    expect(() => parseAccepted(text)).toThrow(message);
  });
});

describe("runNpmAudit: npm audit ends with 0 or 1 and prints its report, or the check fails", () => {
  const ending = (result: Record<string, unknown>) => () => runNpmAudit("/somewhere", (() => ({ stdout: "", stderr: "", status: 0, signal: null, ...result })) as never);

  it("asks the registry for the JSON report in the folder it is given, without a shell and with a time limit", () => {
    const calls: unknown[][] = [];
    const out = runNpmAudit("/somewhere", ((...args: unknown[]) => {
      calls.push(args);
      return { stdout: "{}", stderr: "", status: 1, signal: null };
    }) as never);
    expect(out).toBe("{}");
    expect(calls).toHaveLength(1);
    expect(calls[0].slice(0, 2)).toEqual(["npm", ["audit", "--json", "--offline=false"]]);
    expect(calls[0][2]).toMatchObject({ cwd: "/somewhere", timeout: NPM_AUDIT_TIMEOUT_MS });
    // Under the five minutes of the job: the script fails first, and a failed job is what opens the issue.
    expect(NPM_AUDIT_TIMEOUT_MS).toBeGreaterThan(0);
    expect(NPM_AUDIT_TIMEOUT_MS).toBeLessThanOrEqual(180_000);
    expect(calls[0][2]).not.toHaveProperty("shell");
  });

  it("returns the output when npm audit exits with 0 (no findings) or 1 (findings)", () => {
    expect(ending({ status: 0, stdout: "{}" })()).toBe("{}");
    expect(ending({ status: 1, stdout: "{}" })()).toBe("{}");
  });

  it.each([
    ["npm is not there", { error: Object.assign(new Error("spawnSync npm ENOENT"), { code: "ENOENT" }), status: null }, /could not run: spawnSync npm ENOENT/],
    ["it is killed", { signal: "SIGKILL", status: null, stdout: "{}" }, /stopped by SIGKILL/],
    ["it runs out of time", { error: Object.assign(new Error("spawnSync npm ETIMEDOUT"), { code: "ETIMEDOUT" }), signal: "SIGTERM", status: null, stdout: "{}" }, /could not run: spawnSync npm ETIMEDOUT/],
    ["it exits with 2", { status: 2, stdout: "{}", stderr: "npm error audit endpoint returned an error" }, /exited with 2: npm error audit endpoint returned an error/],
    ["it has no exit status", { status: null, stdout: "{}" }, /exited with null/],
    ["it prints nothing and exits with 0", { status: 0, stdout: "" }, /printed nothing \(exit 0\)/],
    ["it prints only white space", { status: 1, stdout: " \n" }, /printed nothing \(exit 1\)/],
  ])("throws when %s", (_name, result, message) => {
    expect(ending(result)).toThrow(message);
  });
});

describe("auditReport", () => {
  it("says what fails and what is only reported", () => {
    const findings = parseAudit(JSON.stringify(audit([TAR, CACACHE, { name: "semver", severity: "moderate", advisories: [{ id: id(7), severity: "moderate" }] }])));
    const list = parseAccepted(accepted(entry("tar", [id(1), id(2)])));
    const report = auditReport({ findings, accepted: list, ...compareAudit(findings, list, TODAY), today: TODAY });
    expect(report).toContain("## npm audit: the check failed");
    expect(report).toContain("npm audit reports 3 findings: 1 critical, 1 high, 1 moderate, 0 low.");
    expect(report).toContain(`(\`${ACCEPTED_FILE}\`) has 1 entries`);
    expect(report).toContain("### Fails the check\n\n- cacache: high finding that is not on the accepted list");
    expect(report).toContain("### Reported, does not fail the check\n\n- semver: moderate finding that is not on the accepted list");
  });

  it("has a heading of its own when nothing fails", () => {
    const findings = parseAudit(JSON.stringify(audit([TAR, CACACHE])));
    const list = parseAccepted(LISTED);
    const report = auditReport({ findings, accepted: list, problems: [], notes: [], today: TODAY });
    expect(report).toContain("## npm audit: nothing outside the accepted list");
    expect(report).not.toContain("###");
  });
});

describe("scripts/check-npm-audit.mjs", () => {
  /** Runs the script in an empty folder. `npm`, when given, is the script of a made-up npm, the only one on PATH. */
  function run(files: { audit?: string; accepted: string; npm?: string }, extra: string[] = []) {
    const dir = tempDir();
    const report = path.join(dir, "report.md");
    const summary = path.join(dir, "summary.md");
    writeFileSync(path.join(dir, "accepted.json"), files.accepted);
    const args = ["--accepted", path.join(dir, "accepted.json"), "--report", report];
    if (files.audit !== undefined) {
      writeFileSync(path.join(dir, "audit.json"), files.audit);
      args.push("--audit-json", path.join(dir, "audit.json"));
    }
    const bin = path.join(dir, "bin");
    mkdirSync(bin);
    if (files.npm !== undefined) {
      writeFileSync(path.join(bin, "npm"), `#!/bin/sh\n${files.npm}\n`);
      chmodSync(path.join(bin, "npm"), 0o755);
    }
    const result = spawnSync(process.execPath, [SCRIPT, ...args, ...extra], {
      cwd: dir,
      encoding: "utf-8",
      // Only the made-up npm is on PATH (sh is found by its absolute path): the real npm, and the registry, are out of reach.
      env: { NODE_ENV: "test", PATH: bin, GITHUB_STEP_SUMMARY: summary },
    });
    const text = (file: string) => (existsSync(file) ? readFileSync(file, "utf-8") : null);
    return { status: result.status, stdout: result.stdout, stderr: result.stderr, report: text(report), summary: text(summary) };
  }
  const ok = JSON.stringify(audit([TAR, CACACHE]));

  it("exits with 0 and writes the report when everything is on the list", () => {
    const result = run({ audit: ok, accepted: LISTED });
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
    expect(result.report).toContain("## npm audit: nothing outside the accepted list");
    expect(result.summary).toBe(result.report);
    expect(result.stdout).toContain(result.report);
  });

  it("exits with 1 and names a new high finding", () => {
    const result = run({ audit: JSON.stringify(audit([TAR, CACACHE, { name: "node-forge", severity: "high", advisories: [{ id: id(9), severity: "high" }] }])), accepted: LISTED });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(`::error::node-forge: high finding that is not on the accepted list (${id(9)})`);
    expect(result.report).toContain("### Fails the check");
    expect(result.summary).toBe(result.report);
  });

  it("exits with 0 and reports a new moderate finding", () => {
    const result = run({ audit: JSON.stringify(audit([TAR, CACACHE, { name: "semver", severity: "moderate", advisories: [{ id: id(7), severity: "moderate" }] }])), accepted: LISTED });
    expect(result.status).toBe(0);
    expect(result.stderr).toBe("");
    expect(result.report).toContain("### Reported, does not fail the check\n\n- semver: moderate finding");
  });

  it("exits with 1 on an entry that no longer applies", () => {
    const result = run({ audit: JSON.stringify(audit([TAR])), accepted: LISTED });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("::error::cacache: npm audit no longer reports it");
  });

  it("exits with 1 when a review date has passed, by the clock of the run", () => {
    const result = run({ audit: ok, accepted: accepted(entry("tar", [id(1), id(2)], "2020-01-01"), entry("cacache", [])) });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("::error::tar: its review date, 2020-01-01, has passed");
  });

  it.each([
    ["an npm audit output that is not JSON", { audit: "npm error code E503", accepted: LISTED }, "npm audit did not print JSON"],
    ["npm's error object", { audit: JSON.stringify({ error: { code: "ENOAUDIT", summary: "Your configured registry does not support audit requests." } }), accepted: LISTED }, "npm audit reported an error: Your configured registry"],
    ["an empty object from npm audit", { audit: "{}", accepted: LISTED }, "report version undefined"],
    ["an accepted list that is not JSON", { audit: ok, accepted: "{" }, "the accepted list is not JSON"],
    ["an entry without a reason", { audit: ok, accepted: JSON.stringify({ entries: [{ ...entry("tar", [id(1), id(2)]), reason: "" }] }) }, 'has no "reason"'],
  ])("exits with 1 on %s, and says nothing was compared", (_name, files, message) => {
    const result = run(files);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("::error::The npm audit check could not finish: ");
    expect(result.stderr).toContain(message);
    expect(result.report).toContain("## npm audit: the check could not finish");
    expect(result.report).toContain("Nothing was compared with the accepted list");
    expect(result.report).not.toContain("nothing outside the accepted list");
    expect(result.summary).toBe(result.report);
  });

  it("runs npm audit itself when it is given no output, and reads what it prints", () => {
    const dir = tempDir();
    writeFileSync(path.join(dir, "out.json"), ok);
    const result = run({ accepted: LISTED, npm: `[ "$*" = "audit --json --offline=false" ] || exit 9\n/bin/cat "${path.join(dir, "out.json")}"\nexit 1` });
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
  });

  it.each([
    ["there is no npm", undefined, "npm audit could not run"],
    ["npm audit exits with 2", 'echo \'{"auditReportVersion":2,"vulnerabilities":{},"metadata":{"vulnerabilities":{"info":0,"low":0,"moderate":0,"high":0,"critical":0,"total":0}}}\'\nexit 2', "npm audit exited with 2"],
    ["npm audit prints nothing and exits with 0", "exit 0", "npm audit printed nothing (exit 0)"],
    ["npm audit prints an error and exits with 1", "echo 'npm error network request failed' >&2\necho 'npm error'\nexit 1", "npm audit did not print JSON"],
    ["npm audit prints an empty object and exits with 0", "echo '{}'\nexit 0", "report version undefined"],
  ])("exits with 1 when %s", (_name, npm, message) => {
    const result = run({ accepted: LISTED, npm });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(message);
    expect(result.report).toContain("## npm audit: the check could not finish");
  });

  it("exits with 1 on an option it does not know, or one without a value", () => {
    for (const extra of [["--today", "2020-01-01"], ["--audit-json"]]) {
      const result = run({ audit: ok, accepted: LISTED }, extra);
      expect(result.status).toBe(1);
      expect(result.stderr).toContain("could not finish: usage: check-npm-audit.mjs");
    }
  });

  it("runs the check when it is started through a symbolic link", () => {
    const dir = tempDir();
    const link = path.join(dir, "link.mjs");
    symlinkSync(SCRIPT, link);
    writeFileSync(path.join(dir, "audit.json"), JSON.stringify(audit([TAR, CACACHE, { name: "node-forge", severity: "high", advisories: [{ id: id(9), severity: "high" }] }])));
    writeFileSync(path.join(dir, "accepted.json"), LISTED);
    const result = spawnSync(process.execPath, [link, "--audit-json", path.join(dir, "audit.json"), "--accepted", path.join(dir, "accepted.json")], { encoding: "utf-8" });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("::error::node-forge: high finding that is not on the accepted list");
  });

  it("exits with 1 when it cannot write the report, even with nothing to fail on", () => {
    const result = run({ audit: ok, accepted: LISTED }, ["--report", "/nonexistent-folder/report.md"]);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("could not write the report to /nonexistent-folder/report.md");
  });
});

describe(".github/npm-audit-accepted.json", () => {
  const entries = parseAccepted(readFileSync(path.join(REPO, ACCEPTED_FILE), "utf-8"));

  it("is a complete list, with no review date more than six months away", () => {
    // parseAccepted throws on an incomplete entry. An empty list is fine: it is what stays when everything is fixed.
    const limit = new Date(Date.now() + 184 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
    for (const e of entries) expect(e.reviewBy <= limit, `${e.package}: ${e.reviewBy}`).toBe(true);
  });

  it("gives the entries of one group the same phase", () => {
    const GROUPS = [
      "email (corre en el worker)",
      "mobile",
      "raíz (CLI de Prisma)",
      "web (y la copia de @expo/metro-config, de mobile)",
      "web, worker, email y storage (solo desarrollo y CI)",
    ];
    const phases = new Map<string, Set<string>>();
    for (const e of entries) phases.set(e.workspace, (phases.get(e.workspace) ?? new Set()).add(e.phase));
    for (const [workspace, set] of phases) {
      expect(GROUPS, workspace).toContain(workspace);
      expect([...set], workspace).toHaveLength(1);
    }
  });
});

describe(".github/workflows/npm-audit.yml", () => {
  const text = readFileSync(path.join(REPO, ".github/workflows/npm-audit.yml"), "utf-8");
  const workflow = parse(text) as {
    on: { pull_request: { paths: string[] }; schedule: { cron: string }[]; workflow_dispatch: unknown };
    concurrency: { group: string };
    permissions: Record<string, string>;
    jobs: Record<string, { if?: string; needs?: string; permissions?: Record<string, string>; steps: Record<string, any>[] }>;
  };

  it("runs on the pull requests that change a package.json or the lockfile, on the check's own files, and once a week", () => {
    expect(Object.keys(workflow.on).sort()).toEqual(["pull_request", "schedule", "workflow_dispatch"]);
    // Paths and nothing else: no `types` or `branches` that would leave a pull request out.
    expect(Object.keys(workflow.on.pull_request)).toEqual(["paths"]);
    expect(workflow.on.pull_request.paths).toEqual([
      "package.json",
      "**/package.json",
      "package-lock.json",
      ".npmrc",
      "scripts/check-npm-audit.mjs",
      ACCEPTED_FILE,
      ".github/workflows/npm-audit.yml",
    ]);
    expect(workflow.on.schedule).toHaveLength(1);
    // Minute, hour, any day of the month, any month, one day of the week.
    expect(workflow.on.schedule[0].cron).toMatch(/^\d{1,2} \d{1,2} \* \* [0-6]$/);
    // A manual run and the weekly one are in different groups, so neither cancels the other.
    expect(workflow.concurrency.group).toBe("npm-audit-${{ github.event_name }}-${{ github.ref }}");
  });

  it("holds no secret and can only read the repository, but for the job that writes the issue", () => {
    expect(text).not.toMatch(/secrets\./);
    expect(text).not.toMatch(/pull_request_target/);
    expect(workflow.permissions).toEqual({ contents: "read" });
    expect(Object.keys(workflow.jobs)).toEqual(["audit", "issue"]);
    expect(workflow.jobs.audit.permissions).toBeUndefined();
    expect(workflow.jobs.issue.permissions).toEqual({ issues: "write" });
    // The token is named once, in the job that writes the issue.
    expect(text.match(/github\.token|GITHUB_TOKEN/g)).toEqual(["github.token"]);
    expect(JSON.stringify(workflow.jobs.audit)).not.toMatch(/github\.token|GH_TOKEN/);
    expect(workflow.jobs.audit.steps[0]).toEqual({ uses: "actions/checkout@v7", with: { "persist-credentials": false } });
  });

  it("runs the check as a step that nothing lets fail in silence, and installs nothing", () => {
    const steps = workflow.jobs.audit.steps;
    const check = steps.filter((step) => typeof step.run === "string" && step.run.includes("check-npm-audit.mjs"));
    expect(check).toEqual([{ name: "Compare npm audit with the accepted list", run: 'node scripts/check-npm-audit.mjs --report "$RUNNER_TEMP/npm-audit-report.md"' }]);
    // The job runs on every event of the workflow, and the steps before the check have no condition.
    expect(workflow.jobs.audit.if).toBeUndefined();
    expect(steps.slice(0, steps.indexOf(check[0]) + 1).filter((step) => "if" in step)).toEqual([]);
    expect(steps[1]).toEqual({ uses: "actions/setup-node@v7", with: { "node-version-file": ".nvmrc", "package-manager-cache": false } });
    expect(steps.at(-1)).toMatchObject({ id: "report", if: "failure() && github.event_name == 'schedule'" });
    expect((workflow.jobs.audit as { outputs?: unknown }).outputs).toEqual({ report: "${{ steps.report.outputs.report }}" });
    expect(text).not.toMatch(/continue-on-error/);
    expect(text).not.toMatch(/\|\|\s*true/);
    expect(text).not.toMatch(/npm (?:ci|install|i)\b/);
    expect(text).not.toMatch(/audit fix/);
  });

  it("writes the issue only after a failed weekly run, and comments on the open one instead of opening another", () => {
    const issue = workflow.jobs.issue;
    expect(issue.needs).toBe("audit");
    // A cancelled weekly run (its time limit) counts: anything but success.
    expect(issue.if).toBe("always() && github.event_name == 'schedule' && needs.audit.result != 'success'");
    expect(issue.steps).toHaveLength(1);
    const { env, run } = issue.steps[0] as { env: Record<string, string>; run: string };
    // What the run prints reaches the shell as an environment variable, never as text of the script.
    expect(run).not.toMatch(/\$\{\{/);
    expect(env.REPORT).toBe("${{ needs.audit.outputs.report }}");
    expect(env.GH_TOKEN).toBe("${{ github.token }}");
    expect(run).toMatch(/gh issue list --state open --author "app\/github-actions" [^\n]*select\(\.title == env\.TITLE\)/);
    expect(run).toMatch(/if \[ -n "\$number" \]; then\n\s+gh issue comment "\$number" --body-file "\$body"\nelse\n\s+gh issue create --title "\$TITLE" --body-file "\$body"\nfi/);
  });
});
