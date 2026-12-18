import { afterAll, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createRequire } from "node:module";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { BLOB_REPORT_VERSION, E2E_ACCOUNTS, E2E_STALLED, blobEvents, blobPayloads, privateDir, runSecrets, scanArtifacts, unzipEntries } from "../../../../scripts/e2e-accounts.mjs";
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

function artifacts(files: Record<string, string | Buffer>) {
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

  // D72: a zip64 archive keeps its real entry count and central directory offset in another record.
  it.each([
    ["an entry count of 0xffff", 10, 2, 0xffff],
    ["a central directory offset of 0xffffffff", 16, 4, 0xffffffff],
  ])("refuses a zip64 archive (%s) rather than read the wrong bytes", (_case, at, bytes, value) => {
    const buf = zip({ "a.md": "uno" });
    const eocd = buf.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
    if (bytes === 2) buf.writeUInt16LE(value, eocd + at);
    else buf.writeUInt32LE(value, eocd + at);
    expect(() => unzipEntries(buf)).toThrow("zip64 archive is not supported");
  });

  // D72: a stored entry cut short would come back short, and only part of it scanned.
  it("refuses an entry that runs past the end of the archive", () => {
    const buf = zip({ "a.md": "uno", "b.txt": "dos" });
    const header = Buffer.from([0x50, 0x4b, 0x01, 0x02]);
    const second = buf.indexOf(header, buf.indexOf(header) + 1);
    buf.writeUInt32LE(buf.length, second + 20);
    expect(() => unzipEntries(buf)).toThrow("zip entry b.txt runs past the end of the archive");
  });

  // D72: the scan reads one level of zip; a zip inside one would be searched as compressed bytes.
  it.each([
    ["a blob report's entry named .zip", { "blob/report-1.zip": zip({ "resources/trace.zip": "cualquier cosa" }) }, "resources/trace.zip"],
    ["a blob report's entry that starts as a zip", { "blob/report-1.zip": zip({ "resources/abc": "PK\u0003\u0004 otro zip" }) }, "resources/abc"],
    ["an entry of the HTML report's embedded zip", { "report/index.html": htmlReport({ "data/trace.zip": "cualquier cosa" }) }, "data/trace.zip"],
  ])("fails the scan of a zip inside a zip (%s)", (_case, files, name) => {
    const dir = artifacts(files);
    expect(() => scanArtifacts(dir, temp("d72-extract-"), [PASSWORD])).toThrow(`zip inside a zip: ${name}: the scan reads one level of zip`);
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
      "blob/report-1.zip (zip) report.jsonl: line 6 is not JSON, so it cannot be read",
    );
  });

  it("refuses a blob of another format version, or without its metadata line first", () => {
    const event = JSON.stringify({ method: "onAttach", params: { attachments: [{ base64: b64("uno") }] } });
    const noVersion = JSON.stringify({ method: "onBlobReportMetadata", params: {} });
    for (const jsonl of [`${blobMeta(1, 4, 3)}\n${event}`, `${event}\n${blobMeta(1, 4)}`, `\n${noVersion}\n${event}`, "", "\n\n"]) {
      expect(() => blobPayloads(jsonl, "blob/report-1.zip (zip) report.jsonl")).toThrow(
        "blob/report-1.zip (zip) report.jsonl: not a blob report of version 2: check what the new version keeps as base64 (the scan) and in its events (the shard check)",
      );
    }
  });

  // D72: the scan and the shard check read fields of one blob format. A Playwright upgrade that
  // writes another fails here, before CI, until both are checked against it.
  it("reads the blob format of the installed Playwright", () => {
    const lib = path.join(path.dirname(createRequire(path.join(REPO, "apps/web/package.json")).resolve("playwright/package.json")), "lib");
    const versions = new Set<number>();
    for (const file of readdirSync(lib, { recursive: true, encoding: "utf-8" }).filter((name) => name.endsWith(".js"))) {
      for (const match of readFileSync(path.join(lib, file), "utf-8").matchAll(/\b(?:var|let|const) currentBlobReportVersion = (\d+);/g)) versions.add(Number(match[1]));
    }
    expect([...versions], "where Playwright keeps its blob report version").toEqual([BLOB_REPORT_VERSION]);
  });

  // D72: a shard's blob report keeps each matcher's expected value (params.expected), which the HTML
  // report does not: toHaveText(temporary) put a temporary password in shard 2's blob, and its scan
  // failed, and .not.toBe(before.access_token) put a session token in shard 3's. Each spec's registered
  // secrets and Auth's session tokens stay out of matchers; the scan still has the last word for a
  // registered secret, and gitleaks for a JWT. The check reads names: a copy under another name, or
  // a refresh token (opaque, which gitleaks does not know), it cannot see.
  const E2E = path.join(REPO, "apps/web/__tests__/e2e");
  // Auth's session tokens, which no spec registers: found by their name.
  const SESSION_TOKEN = /\b(?:access_token|refresh_token|provider_token|provider_refresh_token)\b/;
  const escape = (name: string) => name.replace(/\$/g, "\\$");

  /** Each matcher call (`.toX(...)`, `.not.toX(...)`) with all its arguments, up to its closing parenthesis. */
  function matcherCalls(source: string): string[] {
    return [...source.matchAll(/\.(?:not\.)?to[A-Z]\w*\(/g)].map((match) => {
      let depth = 1;
      let end = match.index + match[0].length;
      for (; end < source.length && depth > 0; end++) depth += source[end] === "(" ? 1 : source[end] === ")" ? -1 : 0;
      return source.slice(match.index, end);
    });
  }

  /**
   * The matcher calls given a registered secret, in any argument and any expression but its length, or a
   * session token. Quoted strings and object keys are not the variable: a key or a word named like it is skipped.
   */
  function secretsInMatchers(source: string): string[] {
    const names = [...source.matchAll(/registerSecret\(\s*([A-Za-z_$][\w$]*)\s*\)/g)].map((match) => match[1]);
    return matcherCalls(source).filter((call) => {
      const args = call.slice(call.indexOf("(") + 1);
      const code = args.replace(/"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'/g, '""');
      return (
        SESSION_TOKEN.test(args) ||
        names.some((name) => {
          const bare = code
            .replace(new RegExp(`([{,]\\s*)${escape(name)}\\s*:`, "g"), "$1:")
            .replace(new RegExp(`(?<![\\w$.])${escape(name)}\\.length\\b`, "g"), "");
          return new RegExp(`(?<![\\w$.])${escape(name)}(?![\\w$])`).test(bare);
        })
      );
    });
  }

  it("finds a registered secret passed to a matcher, in any argument and any expression", () => {
    const source = [
      "registerSecret(temporary);",
      "await expect(code).toHaveText(temporary);",
      'expect(a).not.toBe( temporary , "x");',
      'await expect(field).toHaveAttribute("value", temporary);',
      "await expect(page).toHaveURL(`/x?t=${temporary}`);",
      "expect(list).toEqual([temporary.trim()]);",
    ].join("\n");
    expect(secretsInMatchers(source)).toEqual([
      ".toHaveText(temporary)",
      '.not.toBe( temporary , "x")',
      '.toHaveAttribute("value", temporary)',
      ".toHaveURL(`/x?t=${temporary}`)",
      ".toEqual([temporary.trim()])",
    ]);
    // Its length, a flag computed outside the matcher, another variable whose name only contains it, a key or a word.
    expect(
      secretsInMatchers(
        'registerSecret(temporary);\nexpect(text.includes(temporary)).toBe(false);\nexpect(code).toHaveCount(Math.ceil(temporary.length / 4));\nexpect(x).toBe(temporaryShown);\nexpect(y).toBe(o.temporary);\nexpect(r).toEqual([{ temporary: true, method: "temporary" }]);',
      ),
    ).toEqual([]);
    // A shorthand key is the variable itself.
    expect(secretsInMatchers("registerSecret(temporary);\nexpect(r).toEqual({ temporary });")).toEqual([".toEqual({ temporary })"]);
  });

  // D72: a shard's blob report caught a live session token in .not.toBe() (session-window.spec.ts).
  it("finds a session token passed to a matcher, registered or not", () => {
    expect(
      secretsInMatchers("expect(after.access_token).not.toBe(before.access_token);\nexpect(x).toEqual(session?.refresh_token);\nexpect(y).toBe(provider_token)"),
    ).toEqual([".not.toBe(before.access_token)", ".toEqual(session?.refresh_token)", ".toBe(provider_token)"]);
    expect(secretsInMatchers('expect(after.access_token !== before.access_token, "renewed").toBe(true);\nexpect(r).toEqual({ code: "refresh_token_not_found" });')).toEqual(
      [],
    );
  });

  it("no e2e spec passes a secret it registered, or a session token, to a matcher", () => {
    const specs = readdirSync(E2E, { recursive: true, encoding: "utf-8" }).filter((file) => file.endsWith(".ts"));
    const registering = specs.filter((file) => readFileSync(path.join(E2E, file), "utf-8").includes("registerSecret("));
    expect(registering.length).toBeGreaterThan(4);
    expect(specs.flatMap((file) => secretsInMatchers(readFileSync(path.join(E2E, file), "utf-8")).map((hit) => `${file}: ${hit}`))).toEqual([]);
  });

  // D72: the scan and the shard check (scripts/e2e-shards.mjs) read the blob's events the same way.
  it("reads a blob's events in order, skipping blank lines", () => {
    const events = blobEvents(`${blobLines({ method: "onBegin" }, { method: "onEnd" })}\n\n`, "x");
    expect(events.map((event: { method: string }) => event.method)).toEqual(["onBlobReportMetadata", "onBegin", "onEnd"]);
  });

  // D72: an entry's name is a path inside its own folder of the extract dir, or the scan stops.
  it.each([
    ["a shard's blob report", (name: string) => ({ "blob/report-1.zip": zip({ "report.jsonl": blobMeta(1, 4), [name]: "fuera" }) })],
    ["the HTML report's embedded zip", (name: string) => ({ "report/index.html": htmlReport({ "report.json": "{}", [name]: "fuera" }) })],
  ])("refuses a zip entry outside its folder in %s, writing nothing outside it", (_case, files) => {
    for (const name of ["../fuera.txt", "../../fuera.txt", "data/../../fuera.txt", "."]) {
      const dir = artifacts(files(name));
      const base = temp("d72-extract-");
      expect(() => scanArtifacts(dir, path.join(base, "extract"), [PASSWORD])).toThrow(`zip entry outside its folder: ${name}`);
      const written = readdirSync(base, { recursive: true, encoding: "utf-8" });
      expect(written.filter((file) => file.endsWith("fuera.txt"))).toEqual([]);
    }
  });

  it("extracts an entry whose name only starts with two dots", () => {
    const dir = artifacts({ "report/index.html": htmlReport({ "report.json": "{}", "..datos/a.md": "nada" }) });
    const extract = temp("d72-extract-");
    expect(scanArtifacts(dir, extract, [PASSWORD]).hits).toEqual([]);
    expect(readFileSync(path.join(extract, "report/index.html.zip-0/..datos/a.md"), "utf-8")).toBe("nada");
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

  // D72: why shard 2 of the pull request's first CI run failed its scan. A matcher's expected value, here
  // toHaveText() given a registered secret, stays in its step's params in the shard's blob report. The values
  // are made at run time. What this pins is the scan: it finds the secret by its bytes in the blob's
  // report.jsonl, whatever the field (the test above covers the base64 values).
  it("fails the scan of a shard whose blob report holds a registered secret in a step, never printing it", () => {
    const priv = temp("d72-private-");
    const secret = randomBytes(12).toString("base64url");
    const accounts = { password: randomBytes(18).toString("base64url"), accounts: { admin: { totp: { secret: randomBytes(20).toString("hex") } } } };
    writeFileSync(path.join(priv, "accounts.json"), JSON.stringify(accounts));
    writeFileSync(path.join(priv, "runtime-secrets.txt"), `${secret}\n`);
    const shard = (expected: string) => {
      const step = { id: "s1", title: 'Expect "toHaveText"', category: "expect", params: { expected } };
      const dir = artifacts({ "axe/axe-summary.md": "Ninguna." });
      mkdirSync(path.join(dir, "blob"));
      const lines = [blobMeta(2, 4), JSON.stringify({ method: "onStepBegin", params: { testId: "t1", resultId: "r1", step } })].join("\n");
      writeFileSync(path.join(dir, "blob/report-2.zip"), zip({ "report.jsonl": lines }, { descriptor: true }));
      return dir;
    };
    const scan = (dir: string) =>
      spawnSync(process.execPath, [SCRIPT, "scan", dir, temp("d72-extract-")], { encoding: "utf-8", env: { ...process.env, E2E_PRIVATE_DIR: priv } });
    const failed = scan(shard(secret));
    expect(failed.status).toBe(1);
    expect(failed.stderr).toContain("::error::an e2e secret appears in the artifacts: blob/report-2.zip (zip) report.jsonl");
    expect(failed.stdout + failed.stderr).not.toContain(secret);
    const clean = scan(shard("Contraseña temporal"));
    expect(clean.status, clean.stderr).toBe(0);
    expect(clean.stdout).toContain("no match, no recovery-token shape");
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
