// npm audit against the list of accepted findings (D33, note of 2026-12-29).
// The findings that stay open, because their fix is a major version or does
// not exist yet, are written down one by one in .github/npm-audit-accepted.json
// with the reason they cannot be exploited here, the phase that closes them
// and a date to look at them again. This script fails when:
//  - npm audit reports a high or critical finding, or a high or critical
//    advisory on a listed package, that the list does not have;
//  - the list has an entry, or an advisory in an entry, that npm audit no
//    longer reports (the entry is deleted in the same change that fixes it);
//  - npm audit rates a listed package higher than its entry says (the reason
//    was written for the lower severity);
//  - the review date of an entry has passed;
//  - npm audit fails, or prints something this script does not understand.
// A moderate or lower finding that is not on the list is reported, and the
// run stays green.
//   node scripts/check-npm-audit.mjs [--audit-json <file>] [--accepted <file>] [--report <file>]
// Without --audit-json it runs `npm audit --json` in the current directory,
// which reads package-lock.json and asks the registry; it needs no node_modules.
// Not looked at: where a listed package is installed. An entry accepts its
// package wherever the lockfile puts it, so the conditions on who reaches it
// stay with apps/web/__tests__/scripts/npm-audit-open-findings.test.ts.
import { spawnSync } from "node:child_process";
import { appendFileSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export const SEVERITIES = ["info", "low", "moderate", "high", "critical"];
const BLOCKING = new Set(["high", "critical"]);
export const ACCEPTED_FILE = ".github/npm-audit-accepted.json";
const ADVISORY_ID = /^GHSA-[0-9a-z]{4}-[0-9a-z]{4}-[0-9a-z]{4}$/;
const ADVISORY_URL = /^https:\/\/github\.com\/advisories\/(GHSA-[0-9a-z]{4}-[0-9a-z]{4}-[0-9a-z]{4})$/;
const ENTRY_KEYS = ["package", "severity", "advisories", "workspace", "reason", "phase", "reviewBy"];
// npm audit waits up to five minutes for the registry, and tries again. Past this the check fails by itself, with a message, before the job's own limit cancels it.
export const NPM_AUDIT_TIMEOUT_MS = 120_000;

const isObject = (value) => typeof value === "object" && value !== null && !Array.isArray(value);
const isText = (value) => typeof value === "string" && value.trim() !== "";

/**
 * The findings of `npm audit --json` (report version 2): one per package, with
 * the advisories filed against the package itself. A finding with no advisory
 * of its own is there because it depends on another finding. Throws on
 * anything else, so that an error of npm or a format this script does not
 * know is never read as "no findings".
 */
export function parseAudit(text) {
  let report;
  try {
    report = JSON.parse(text);
  } catch {
    throw new Error("npm audit did not print JSON");
  }
  if (!isObject(report)) throw new Error("npm audit printed JSON that is not an object");
  if (report.error !== undefined) {
    const detail = isObject(report.error) ? (report.error.summary ?? report.error.code) : report.error;
    throw new Error(`npm audit reported an error: ${String(detail ?? "no detail")}`);
  }
  if (report.auditReportVersion !== 2) throw new Error(`npm audit printed report version ${JSON.stringify(report.auditReportVersion)}, and this check reads version 2`);
  if (!isObject(report.vulnerabilities)) throw new Error('npm audit printed no "vulnerabilities" object');
  const totals = report.metadata?.vulnerabilities;
  if (!isObject(totals)) throw new Error('npm audit printed no "metadata.vulnerabilities" totals');

  const findings = Object.entries(report.vulnerabilities).map(([name, finding]) => {
    if (!isObject(finding) || finding.name !== name) throw new Error(`npm audit: the finding "${name}" is not an object with that name`);
    if (!SEVERITIES.includes(finding.severity)) throw new Error(`npm audit: "${name}" has the severity ${JSON.stringify(finding.severity)}, which this check does not know`);
    if (!Array.isArray(finding.via) || finding.via.length === 0) throw new Error(`npm audit: "${name}" does not say what it comes from ("via")`);
    const advisories = [];
    for (const via of finding.via) {
      if (isText(via)) continue;
      const id = isObject(via) && typeof via.url === "string" ? ADVISORY_URL.exec(via.url)?.[1] : undefined;
      if (id === undefined) throw new Error(`npm audit: "${name}" has an advisory without a GitHub advisory URL`);
      if (!SEVERITIES.includes(via.severity)) throw new Error(`npm audit: ${id} of "${name}" has the severity ${JSON.stringify(via.severity)}, which this check does not know`);
      advisories.push({ id, severity: via.severity, title: typeof via.title === "string" ? via.title : "" });
    }
    return { name, severity: finding.severity, advisories };
  });

  // npm's own totals have to agree with what was read: a report cut short, or
  // findings in a place this script does not look at, would otherwise pass.
  for (const severity of SEVERITIES) {
    const read = findings.filter((finding) => finding.severity === severity).length;
    if (totals[severity] !== read) throw new Error(`npm audit counts ${JSON.stringify(totals[severity])} ${severity} findings and lists ${read}`);
  }
  if (totals.total !== findings.length) throw new Error(`npm audit counts ${JSON.stringify(totals.total)} findings and lists ${findings.length}`);
  return findings;
}

function isDate(value) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00Z`);
  // 2027-13-01 is no date at all; 2027-02-30 is read as March 2.
  return !Number.isNaN(date.getTime()) && date.toISOString().startsWith(value);
}

/** The entries of the accepted list. Throws when one is incomplete, repeated or has a field this script does not know. */
export function parseAccepted(text) {
  let list;
  try {
    list = JSON.parse(text);
  } catch {
    throw new Error("the accepted list is not JSON");
  }
  if (!isObject(list) || !Array.isArray(list.entries) || Object.keys(list).some((key) => key !== "entries")) {
    throw new Error('the accepted list is not an object with only "entries"');
  }
  const seen = new Set();
  return list.entries.map((entry, index) => {
    const where = `entry ${index + 1} of the accepted list`;
    if (!isObject(entry)) throw new Error(`${where} is not an object`);
    const unknown = Object.keys(entry).filter((key) => !ENTRY_KEYS.includes(key));
    if (unknown.length > 0) throw new Error(`${where} has the unknown field "${unknown[0]}"`);
    if (!isText(entry.package)) throw new Error(`${where} has no "package"`);
    const named = `${where} ("${entry.package}")`;
    if (seen.has(entry.package)) throw new Error(`${named} repeats a package`);
    seen.add(entry.package);
    if (!SEVERITIES.includes(entry.severity)) throw new Error(`${named} needs "severity": the one npm audit gave the package when the entry was written`);
    if (!Array.isArray(entry.advisories) || entry.advisories.some((id) => typeof id !== "string" || !ADVISORY_ID.test(id))) {
      throw new Error(`${named} needs "advisories": a list of GHSA ids, empty when the package only depends on another finding`);
    }
    if (new Set(entry.advisories).size !== entry.advisories.length) throw new Error(`${named} repeats an advisory`);
    for (const field of ["workspace", "reason", "phase"]) if (!isText(entry[field])) throw new Error(`${named} has no "${field}"`);
    if (!isDate(entry.reviewBy)) throw new Error(`${named} needs "reviewBy" as a date, YYYY-MM-DD`);
    return { package: entry.package, severity: entry.severity, advisories: entry.advisories, workspace: entry.workspace, reason: entry.reason, phase: entry.phase, reviewBy: entry.reviewBy };
  });
}

/**
 * What fails the check (`problems`) and what is only reported (`notes`).
 * `today` is a date, YYYY-MM-DD; an entry is due the day after its `reviewBy`.
 */
export function compareAudit(findings, accepted, today) {
  if (!isDate(today)) throw new Error(`"${today}" is not a date, YYYY-MM-DD`);
  const problems = [];
  const notes = [];
  const entries = new Map(accepted.map((entry) => [entry.package, entry]));
  const reported = new Map(findings.map((finding) => [finding.name, finding]));

  for (const finding of findings) {
    const entry = entries.get(finding.name);
    const ids = finding.advisories.map((advisory) => advisory.id).join(", ") || "it depends on another finding";
    if (entry === undefined) {
      const line = `${finding.name}: ${finding.severity} finding that is not on the accepted list (${ids})`;
      (BLOCKING.has(finding.severity) ? problems : notes).push(line);
      continue;
    }
    if (SEVERITIES.indexOf(finding.severity) > SEVERITIES.indexOf(entry.severity)) {
      problems.push(`${finding.name}: npm audit now rates it ${finding.severity} and its entry was accepted as ${entry.severity}; look at the entry again`);
    }
    for (const advisory of finding.advisories) {
      if (entry.advisories.includes(advisory.id)) continue;
      const line = `${finding.name}: ${advisory.severity} advisory ${advisory.id} is not on the accepted list${advisory.title === "" ? "" : ` (${advisory.title})`}`;
      (BLOCKING.has(advisory.severity) ? problems : notes).push(line);
    }
  }

  for (const entry of accepted) {
    const finding = reported.get(entry.package);
    if (finding === undefined) {
      problems.push(`${entry.package}: npm audit no longer reports it; delete its entry from the accepted list`);
    } else {
      const current = new Set(finding.advisories.map((advisory) => advisory.id));
      for (const id of entry.advisories) {
        if (!current.has(id)) problems.push(`${entry.package}: npm audit no longer reports ${id}; delete it from the entry`);
      }
    }
    if (today > entry.reviewBy) problems.push(`${entry.package}: its review date, ${entry.reviewBy}, has passed; look at the entry again and set a new date`);
  }
  return { problems, notes };
}

/**
 * The output of `npm audit --json`. It exits with 1 when it has findings; any
 * other way of ending is a failure. `--offline=false` is there because an npm
 * configured as offline (npm_config_offline) answers with a well-formed report
 * of zero findings without asking the registry.
 */
export function runNpmAudit(cwd, run = spawnSync) {
  const result = run("npm", ["audit", "--json", "--offline=false"], { cwd, encoding: "utf-8", maxBuffer: 64 * 1024 * 1024, timeout: NPM_AUDIT_TIMEOUT_MS });
  if (result.error) throw new Error(`npm audit could not run: ${result.error.message}`);
  if (result.signal) throw new Error(`npm audit was stopped by ${result.signal}`);
  if (result.status !== 0 && result.status !== 1) throw new Error(`npm audit exited with ${result.status}: ${String(result.stderr ?? "").trim().slice(0, 500)}`);
  if (!isText(result.stdout)) throw new Error(`npm audit printed nothing (exit ${result.status}): ${String(result.stderr ?? "").trim().slice(0, 500)}`);
  return result.stdout;
}

/** The report, in Markdown: the job summary, and the body of the issue a failed weekly run opens. */
export function auditReport({ findings, accepted, problems, notes, today }) {
  const count = (severity) => findings.filter((finding) => finding.severity === severity).length;
  const lines = [
    problems.length > 0 ? "## npm audit: the check failed" : "## npm audit: nothing outside the accepted list",
    "",
    `${today}. npm audit reports ${findings.length} findings: ${count("critical")} critical, ${count("high")} high, ${count("moderate")} moderate, ${count("low") + count("info")} low. The accepted list (\`${ACCEPTED_FILE}\`) has ${accepted.length} entries.`,
  ];
  if (problems.length > 0) lines.push("", "### Fails the check", "", ...problems.map((problem) => `- ${problem}`));
  if (notes.length > 0) lines.push("", "### Reported, does not fail the check", "", ...notes.map((note) => `- ${note}`));
  return `${lines.join("\n")}\n`;
}

// Workflow command data: % and line breaks are escaped, so a message stays one annotation.
const escapeData = (text) => text.replace(/%/g, "%25").replace(/\r/g, "%0D").replace(/\n/g, "%0A");

function options(argv) {
  const found = {};
  for (let index = 0; index < argv.length; index += 2) {
    const name = argv[index];
    if (!["--audit-json", "--accepted", "--report"].includes(name) || argv[index + 1] === undefined) throw new Error(`usage: check-npm-audit.mjs [--audit-json <file>] [--accepted <file>] [--report <file>] (read "${name}")`);
    found[name] = argv[index + 1];
  }
  return found;
}

function main() {
  const today = new Date().toISOString().slice(0, 10);
  let report;
  let failed = true;
  let reportFile;
  try {
    const given = options(process.argv.slice(2));
    reportFile = given["--report"];
    const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
    const accepted = parseAccepted(readFileSync(given["--accepted"] ?? path.join(root, ACCEPTED_FILE), "utf-8"));
    const findings = parseAudit(given["--audit-json"] === undefined ? runNpmAudit(process.cwd()) : readFileSync(given["--audit-json"], "utf-8"));
    const { problems, notes } = compareAudit(findings, accepted, today);
    report = auditReport({ findings, accepted, problems, notes, today });
    for (const problem of problems) console.error(`::error::${escapeData(problem)}`);
    failed = problems.length > 0;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`::error::${escapeData(`The npm audit check could not finish: ${message}`)}`);
    report = `## npm audit: the check could not finish\n\n${today}. ${message}\n\nNothing was compared with the accepted list, so this run says nothing about the findings.\n`;
  }
  console.log(report);
  // The report is extra: failing to write it must not turn a failed check green, nor hide why it failed.
  for (const file of [reportFile, process.env.GITHUB_STEP_SUMMARY]) {
    if (!file) continue;
    try {
      if (file === reportFile) writeFileSync(file, report);
      else appendFileSync(file, report);
    } catch (error) {
      console.error(`::error::${escapeData(`could not write the report to ${file}: ${error instanceof Error ? error.message : String(error)}`)}`);
      failed = true;
    }
  }
  process.exit(failed ? 1 : 0);
}

// The real path: started through a symbolic link, the path Node was given is not this file's, and the check would end without having run.
if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) main();
