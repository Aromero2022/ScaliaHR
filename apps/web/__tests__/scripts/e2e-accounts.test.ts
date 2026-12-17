import { afterAll, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { E2E_ACCOUNTS, E2E_STALLED, blobPayloads, privateDir, runSecrets, scanArtifacts, unzipEntries } from "../../../../scripts/e2e-accounts.mjs";
import { blobMeta, zip } from "./support/zip-fixture";

/**
 * D44: the e2e accounts script. Its database work runs against Supabase local
 * in the CI's e2e jobs (npm run e2e, D72); here, what needs no database: the guards,
 * the private folder and the artifact scan.
 */

const REPO = path.resolve(__dirname, "../../../..");
const SCRIPT = path.join(REPO, "scripts/e2e-accounts.mjs");
const dirs: string[] = [];
afterAll(() => dirs.forEach((dir) => rmSync(dir, { recursive: true, force: true })));
const temp = (prefix: string) => {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
};

// Fake values with low entropy on purpose, so gitleaks (D33) does not take them for keys.
const PASSWORD = "contrasena-falsa-".repeat(2);
const TOTP = "JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP";

function htmlReport(files: Record<string, string>) {
  return `<html><script>window.playwrightReportBase64 = "data:application/zip;base64,${zip(files).toString("base64")}";</script></html>`;
}

function artifacts(files: Record<string, string>) {
  const dir = temp("d44-artifacts-");
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    writeFileSync(path.join(dir, name), content);
  }
  return dir;
}

describe("e2e-accounts (D44)", () => {
  // The setup refuses to run otherwise («the stalled request's approver or subject already has an account»), which
  // CI only reaches after building the images. D68 (PR 6b-1) gave e21 an account and found it there.
  it("gives each account its own person, and none to the stalled request's approver or subject (D66, PR 5f)", () => {
    const people = Object.values(E2E_ACCOUNTS as Record<string, { userId: string }>).map((account) => account.userId);
    expect(new Set(people).size).toBe(people.length);
    expect(people).not.toContain(E2E_STALLED.approver);
    expect(people).not.toContain(E2E_STALLED.subject);
  });

  it("refuses a non-local Supabase or database before touching anything", () => {
    const env = { ...process.env, E2E_PRIVATE_DIR: temp("d44-private-") };
    const remote = spawnSync("node", [SCRIPT, "setup", "postgresql://postgres:x@127.0.0.1:54322/postgres", "https://abc.supabase.co", "k", "k"], { encoding: "utf-8", env });
    expect(remote.status).toBe(1);
    expect(remote.stderr).toContain("refusing to seed a non-local Supabase");
    const db = spawnSync("node", [SCRIPT, "setup", "postgresql://postgres:x@db.example.com:5432/postgres", "http://127.0.0.1:54321", "k", "k"], { encoding: "utf-8", env });
    expect(db.status).toBe(1);
    expect(db.stderr).toContain("non-local database");
    const cleanup = spawnSync("node", [SCRIPT, "cleanup", "postgresql://postgres:x@127.0.0.1:54322/postgres?host=db.example.com"], { encoding: "utf-8", env });
    expect(cleanup.status).toBe(1);
    expect(cleanup.stderr).toContain("query parameters");
  });

  it("keeps the secrets in a private folder outside the repository", () => {
    expect(() => privateDir({})).toThrow("E2E_PRIVATE_DIR is not set");
    expect(() => privateDir({ E2E_PRIVATE_DIR: path.join(REPO, "apps/web/e2e-artifacts/private") })).toThrow("outside the repository");
    const dir = privateDir({ E2E_PRIVATE_DIR: temp("d44-private-") });
    expect(spawnSync("stat", ["-c", "%a", dir], { encoding: "utf-8" }).stdout.trim()).toBe("700");
  });

  it("collects the run's secrets, the ones the tests registered included", () => {
    const dir = temp("d44-private-");
    expect(() => runSecrets(dir)).toThrow("the scan needs the secrets of this run");
    writeFileSync(path.join(dir, "accounts.json"), JSON.stringify({ password: PASSWORD, accounts: { admin: { totp: { secret: TOTP } }, empleada: {} } }));
    writeFileSync(path.join(dir, "runtime-secrets.txt"), "MFRGGZDFMZTWQ2LKNNWG23TPOBYXE43U\n\n");
    expect(runSecrets(dir)).toEqual([PASSWORD, TOTP, "MFRGGZDFMZTWQ2LKNNWG23TPOBYXE43U"]);
    writeFileSync(path.join(dir, "accounts.json"), JSON.stringify({ password: "short", accounts: {} }));
    expect(() => runSecrets(dir)).toThrow("too short");
  });

  it("reads the stored and deflated entries of a zip", () => {
    const entries = unzipEntries(zip({ "a.md": "uno", "data/b.json": "dos" }));
    expect(entries.map((e: { name: string; data: Buffer }) => [e.name, e.data.toString()])).toEqual([
      ["a.md", "uno"],
      ["data/b.json", "dos"],
    ]);
  });

  // D72: the blob report's zip keeps each entry's sizes in a data descriptor, not its local header.
  it("reads a zip whose entries keep their sizes in a data descriptor", () => {
    const entries = unzipEntries(zip({ "report.jsonl": "uno\ndos", "b.txt": "tres" }, { descriptor: true }));
    expect(entries.map((e: { name: string; data: Buffer }) => [e.name, e.data.toString()])).toEqual([
      ["report.jsonl", "uno\ndos"],
      ["b.txt", "tres"],
    ]);
  });

  it("refuses a zip64 entry rather than read the wrong bytes", () => {
    const buf = zip({ "a.md": "uno" });
    const central = buf.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
    buf.writeUInt32LE(0xffffffff, central + 20);
    expect(() => unzipEntries(buf)).toThrow("zip64 entry a.md is not supported");
  });

  it("finds a secret in a file, URL-encoded, and inside the HTML report's embedded zip", () => {
    const dir = artifacts({
      "results/x/error-context.md": `- textbox "Contraseña": ${PASSWORD}`,
      "axe/axe-report.json": JSON.stringify({ url: `/x?s=${encodeURIComponent("clave con espacios/&más")}` }),
      "report/index.html": htmlReport({ "report.json": `{"title":"Fill \\"${PASSWORD}\\""}`, "data/ok.md": "nada" }),
      "captures/login-360-claro.png": "\u0089PNG sin texto",
    });
    const extract = temp("d44-extract-");
    const { files, hits } = scanArtifacts(dir, extract, [PASSWORD, TOTP, "clave con espacios/&más"]);
    expect(hits.sort()).toEqual(["axe/axe-report.json", "report/index.html (embedded) report.json", "results/x/error-context.md"]);
    expect(files).toBe(6);
    // The embedded files stay on disk for gitleaks.
    expect(readFileSync(path.join(extract, "report/index.html.zip-0/report.json"), "utf-8")).toContain("Fill");
  });

  it("passes artifacts that carry no secret", () => {
    const dir = artifacts({
      "report/index.html": htmlReport({ "report.json": '{"title":"Evaluate"}' }),
      "axe/axe-summary.md": "Ninguna.",
    });
    expect(scanArtifacts(dir, temp("d44-extract-"), [PASSWORD, TOTP]).hits).toEqual([]);
  });

  // D68 (Phase 11, PR del token del e2e): a recovery token the tests did not register still fails the scan.
  // Each token is made here, at run time: Auth's token_hash is 56 lowercase hex.
  const recoveryToken = () => randomBytes(28).toString("hex");

  it("finds a value shaped like a recovery token on its own, after # or an escape of it, and inside the embedded zip", () => {
    const dir = artifacts({
      "results/x/error-context.md": `Received: "#${recoveryToken()}"`,
      "axe/axe-report.json": JSON.stringify({ url: `/auth/confirm${encodeURIComponent(`#${recoveryToken()}`)}` }),
      "axe/twice-encoded.txt": `next=%2523${recoveryToken()}`,
      "axe/json-escaped.json": `{"url":"/auth/confirm\\u0023${recoveryToken()}"}`,
      "report/index.html": htmlReport({
        "report.json": `{"message":"Received: \\u001b[31m\\"#${recoveryToken()}\\"\\u001b[39m"}`,
        "data/ok.md": "nada",
      }),
      "skeleton/token.txt": recoveryToken(),
      "captures/login-360-claro.png": "\u0089PNG sin texto",
    });
    const { files, hits, tokens } = scanArtifacts(dir, temp("d44-extract-"), [PASSWORD, TOTP]);
    expect(hits).toEqual([]);
    expect(tokens.sort()).toEqual([
      "axe/axe-report.json",
      "axe/json-escaped.json",
      "axe/twice-encoded.txt",
      "report/index.html (embedded) report.json",
      "results/x/error-context.md",
      "skeleton/token.txt",
    ]);
    expect(files).toBe(9);
  });

  it("fails the scan on a recovery token's shape, naming the file and never the value", () => {
    const priv = temp("d44-private-");
    writeFileSync(path.join(priv, "accounts.json"), JSON.stringify({ password: PASSWORD, accounts: { admin: { totp: { secret: TOTP } } } }));
    const token = recoveryToken();
    const leaked = artifacts({ "report/index.html": htmlReport({ "report.json": `{"message":"Received: \\"#${token}\\""}` }) });
    const scan = (dir: string) =>
      spawnSync(process.execPath, [SCRIPT, "scan", dir, temp("d44-extract-")], {
        encoding: "utf-8",
        env: { ...process.env, E2E_PRIVATE_DIR: priv },
      });
    const failed = scan(leaked);
    expect(failed.status).toBe(1);
    expect(failed.stderr).toContain("::error::a value shaped like a recovery token (56 hex) appears in the artifacts: report/index.html (embedded) report.json");
    expect(failed.stdout + failed.stderr).not.toContain(token);
    const clean = scan(artifacts({ "report/index.html": htmlReport({ "report.json": '{"title":"Evaluate"}' }) }));
    expect(clean.status).toBe(0);
    expect(clean.stdout).toContain("no match, no recovery-token shape");
  });

  it("does not take a longer or shorter hex run for a recovery token", () => {
    const hex = (bytes: number) => randomBytes(bytes).toString("hex");
    const dir = artifacts({
      "axe/sha256.txt": `sha256:${hex(32)}`,
      "axe/sha1.txt": `resource ${hex(20)}.png`,
      "axe/short.txt": `#${hex(28).slice(0, 55)}"`,
      "axe/long.txt": `#${hex(29).slice(0, 57)}"`,
      "report/index.html": htmlReport({ "report.json": `{"id":"${hex(32)}","title":"Evaluate"}` }),
    });
    expect(scanArtifacts(dir, temp("d44-extract-"), [PASSWORD, TOTP]).tokens).toEqual([]);
  });

  // D72: each e2e shard writes a blob report (a zip of event lines), where Playwright keeps
  // attachment bodies and binary output as base64. Its own scan reads both.
  const b64 = (text: string) => Buffer.from(text).toString("base64");
  const blobLines = (...events: unknown[]) => [blobMeta(1, 4), ...events.map((event) => JSON.stringify(event))].join("\n");

  it("decodes the base64 values of a blob's event lines, at any depth, and only those", () => {
    const jsonl = blobLines(
      { method: "onAttach", params: { attachments: [{ name: "a", contentType: "text/plain", base64: b64("uno") }] } },
      { method: "onStdIO", params: { type: "stdout", data: b64("dos"), isBase64: true } },
      { method: "onStdIO", params: { type: "stdout", data: "tres", isBase64: false } },
      { method: "onEnd", params: { result: { status: "passed" } } },
    );
    expect(blobPayloads(`${jsonl}\n\n`, "x").map((payload: Buffer) => payload.toString())).toEqual(["uno", "dos"]);
    expect(() => blobPayloads(`${jsonl}\n{"cut`, "blob/report-1.zip (zip) report.jsonl")).toThrow(
      "blob/report-1.zip (zip) report.jsonl: line 6 is not JSON, so the scan cannot read it",
    );
  });

  it("refuses a blob of another format version, or without its metadata line first", () => {
    const event = JSON.stringify({ method: "onAttach", params: { attachments: [{ base64: b64("uno") }] } });
    const noVersion = JSON.stringify({ method: "onBlobReportMetadata", params: {} });
    for (const jsonl of [`${blobMeta(1, 4, 3)}\n${event}`, `${event}\n${blobMeta(1, 4)}`, `\n${noVersion}\n${event}`]) {
      expect(() => blobPayloads(jsonl, "blob/report-1.zip (zip) report.jsonl")).toThrow(
        "blob/report-1.zip (zip) report.jsonl: not a blob report of version 2, so the scan may not find its base64 values",
      );
    }
  });

  it("finds a secret and a recovery token in a shard's blob report: in its lines and in their base64 values", () => {
    const token = recoveryToken();
    const lines = blobLines(
      { method: "onBegin", params: { title: "sin secretos" } },
      { method: "onAttach", params: { attachments: [{ name: "fill", contentType: "text/plain", base64: b64(`fill ${PASSWORD}`) }] } },
      { method: "onStdIO", params: { type: "stderr", data: b64(`#${token}`), isBase64: true } },
      { method: "onError", params: { message: `totp ${TOTP}` } },
    );
    const dir = artifacts({ "axe/axe-summary.md": "Ninguna." });
    mkdirSync(path.join(dir, "blob"));
    writeFileSync(path.join(dir, "blob/report-1.zip"), zip({ "report.jsonl": lines }, { descriptor: true }));
    const extract = temp("d44-extract-");
    const { files, hits, tokens } = scanArtifacts(dir, extract, [PASSWORD, TOTP]);
    expect(hits.sort()).toEqual(["blob/report-1.zip (zip) report.jsonl", "blob/report-1.zip (zip) report.jsonl (base64 value 0)"]);
    expect(tokens).toEqual(["blob/report-1.zip (zip) report.jsonl (base64 value 1)"]);
    // The zip, its entry and the 2 decoded values, besides the summary.
    expect(files).toBe(5);
    // All on disk for gitleaks.
    expect(readFileSync(path.join(extract, "blob/report-1.zip-entries/report.jsonl"), "utf-8")).toContain("onBegin");
    expect(readFileSync(path.join(extract, "blob/report-1.zip-entries/report.jsonl.base64-0"), "utf-8")).toBe(`fill ${PASSWORD}`);
    expect(readFileSync(path.join(extract, "blob/report-1.zip-entries/report.jsonl.base64-1"), "utf-8")).toBe(`#${token}`);
  });

  it("fails the scan of a blob report whose event lines it cannot read", () => {
    const dir = artifacts({});
    mkdirSync(path.join(dir, "blob"), { recursive: true });
    writeFileSync(path.join(dir, "blob/report-2.zip"), zip({ "report.jsonl": `${blobMeta(2, 4)}\n{no es json` }));
    expect(() => scanArtifacts(dir, temp("d44-extract-"), [PASSWORD])).toThrow("line 2 is not JSON");
  });

  it("scans the merged shards' artifacts for the recovery token's shape, with no secrets (scan-shape)", () => {
    const scanShape = (...args: string[]) => spawnSync(process.execPath, [SCRIPT, "scan-shape", ...args], { encoding: "utf-8" });
    const token = recoveryToken();
    const leaked = scanShape(artifacts({ "report/index.html": htmlReport({ "report.json": `{"message":"#${token}"}` }) }), temp("d44-extract-"));
    expect(leaked.status).toBe(1);
    expect(leaked.stderr).toContain("::error::a value shaped like a recovery token (56 hex) appears in the artifacts: report/index.html (embedded) report.json");
    expect(leaked.stdout + leaked.stderr).not.toContain(token);
    const clean = scanShape(artifacts({ "report/index.html": htmlReport({ "report.json": '{"title":"Evaluate"}' }), "axe/axe-summary.md": "Ninguna." }), temp("d44-extract-"));
    expect(clean.status, clean.stderr).toBe(0);
    expect(clean.stdout).toContain("e2e scan of the merged shards: 3 files (embedded report files included), no recovery-token shape");
    const missing = scanShape(path.join(temp("d44-none-"), "e2e-artifacts"), temp("d44-extract-"));
    expect(missing.status).toBe(1);
    expect(missing.stderr).toContain("::error::no merged artifacts at");
    expect(scanShape(temp("d44-only-one-")).stderr).toContain("usage: e2e-accounts.mjs scan-shape <artifacts-dir> <extract-dir>");
  });
});
