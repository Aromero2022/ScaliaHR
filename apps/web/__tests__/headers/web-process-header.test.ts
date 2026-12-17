import { readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { WEB_PROCESS_HEADER, webProcessHeader } from "@/lib/log/process-header";

/**
 * D64 (Phase 11, PR 3c): the header that says which web process (D36)
 * answered exists only for the CI's two-process e2e. Production never sends
 * it: the helper needs the test variable and a local APP_BASE_URL, and only
 * the CI's e2e jobs (D72) set the variable.
 */
const root = path.resolve(__dirname, "../../../..");
const read = (file: string) => readFileSync(path.join(root, file), "utf8");
const VAR = "SCALIA_TEST_WEB_PROCESS_HEADER";

describe("the web-process header (D64, PR 3c)", () => {
  const local = { WEB_PROCESS_ID: "4321", APP_BASE_URL: "http://localhost:3000" };

  it("is sent only with the test variable on a local stack", () => {
    expect(webProcessHeader({ ...local, [VAR]: "1" })).toBe("4321");
    expect(webProcessHeader({ ...local, APP_BASE_URL: "http://acme.localhost:3000", [VAR]: "1" })).toBe("4321");
  });

  it.each([
    ["without the variable", { ...local }],
    ["with the variable empty", { ...local, [VAR]: "" }],
    ["with a value other than 1", { ...local, [VAR]: "true" }],
    ["on a production host", { ...local, APP_BASE_URL: "https://app.scalia.mx", [VAR]: "1" }],
    ["without APP_BASE_URL", { WEB_PROCESS_ID: "4321", [VAR]: "1" }],
    ["without a process id", { APP_BASE_URL: local.APP_BASE_URL, [VAR]: "1" }],
    ["with a process id that is not a number", { ...local, WEB_PROCESS_ID: "4321\r\nx-a: b", [VAR]: "1" }],
  ])("is not sent %s", (_case, env) => {
    expect(webProcessHeader(env)).toBeNull();
  });

  it("is set by the middleware only through the helper", () => {
    const middleware = read("apps/web/src/middleware.ts");
    expect(middleware).toContain("const processId = webProcessHeader();");
    expect(middleware).toContain("if (processId) response.headers.set(WEB_PROCESS_HEADER, processId);");
    expect(WEB_PROCESS_HEADER).toBe("x-scalia-web-process");
  });

  it("is switched on by no production configuration: only the CI's e2e jobs set the variable", () => {
    // The image and the example environment do not mention it; compose passes it empty by default.
    // Outside docs, only these files name it.
    expect(read("apps/web/Dockerfile")).not.toContain(VAR);
    expect(read(".env.docker.example")).not.toContain(VAR);
    expect(read("docker-compose.yml")).toContain(`${VAR}: \${${VAR}:-}`);
    expect(read("docker-compose.lms.yml")).not.toContain(VAR);
    const tracked = execFileSync("git", ["grep", "-l", VAR, "--", ".", ":!docs"], { cwd: root, encoding: "utf8" }).trim().split("\n").sort();
    expect(tracked).toEqual(
      [
        ".github/workflows/ci.yml",
        // D68 (PR 6a): the e2e helper that tells the two processes apart says which variable to set when it is missing.
        "apps/web/__tests__/e2e/support/tenant-zone.ts",
        "apps/web/__tests__/e2e/two-processes.spec.ts",
        "apps/web/__tests__/headers/web-process-header.test.ts",
        "apps/web/src/lib/log/process-header.ts",
        "docker-compose.yml",
      ].sort(),
    );
    const ci = read(".github/workflows/ci.yml");
    expect(ci.match(new RegExp(`${VAR}: "1"`, "g"))).toHaveLength(1);
    // D72: in the env of the e2e job's local:up, the stack its two-processes.spec.ts runs on.
    const e2eJob = ci.slice(ci.indexOf("\n  e2e:\n"), ci.indexOf("\n  e2e-report:\n"));
    const startStep = e2eJob.split("\n      - ").find((step) => step.includes("run: npm run local:up -- --prebuilt"));
    expect(startStep).toMatch(new RegExp(`\\n {8}env:\\n(?: {10}#.*\\n)* {10}${VAR}: "1"\\n`));
    expect(ci.slice(ci.indexOf("\n  docker:\n"), ci.indexOf("\n  e2e:\n"))).not.toContain(VAR);
  });
});
