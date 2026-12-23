import { afterAll, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { parse } from "yaml";

/**
 * npm audit, 2026-12-23 (docs/ROADMAP.md, «Tabla de cumplimiento», row «Cadena
 * de suministro de npm»). Four groups of findings stay open because their fix
 * is a major version, each on a condition that keeps the vulnerable code away
 * from external input. These tests fail when one of those conditions stops
 * holding:
 *  - mobile (Expo 52): CI runs no Expo tooling and builds no apps/mobile;
 *  - emails (htmlparser2 8 and domutils 3): only packages/email reaches them;
 *  - Prisma CLI (deepmerge-ts 7): it is in neither production image;
 *  - Vitest 3: CI runs it without a listening server (--ui, --api, browser mode).
 */

const REPO = path.resolve(__dirname, "../../../..");
const read = (file: string) => readFileSync(path.join(REPO, file), "utf-8");

/** Every file under the given folders of the repository, without what npm or a build writes. */
const SKIPPED = new Set(["node_modules", ".next", "dist", ".turbo", ".expo", "coverage", "test-results", "playwright-report"]);
function files(...dirs: string[]): string[] {
  return dirs.flatMap((dir) =>
    readdirSync(path.join(REPO, dir)).flatMap((name) => {
      if (SKIPPED.has(name)) return [];
      const rel = path.posix.join(dir, name);
      return statSync(path.join(REPO, rel)).isDirectory() ? files(rel) : [rel];
    }),
  );
}

interface Step {
  name?: string;
  uses?: string;
  run?: string;
  "working-directory"?: string;
}
interface RunDefaults {
  defaults?: { run?: { "working-directory"?: string } };
}
interface Job extends RunDefaults {
  steps?: Step[];
}
interface Workflow extends RunDefaults {
  jobs?: Record<string, Job>;
  runs?: { steps?: Step[] };
}
interface Command {
  file: string;
  step: string;
  /** Where the step runs, from its own setting or the job's or the workflow's default. */
  directory: string;
  run: string;
}

/** Every `run` of the workflows and of the composite actions they use. */
const CI_FILES = files(".github/workflows", ".github/actions").filter((file) => /\.ya?ml$/.test(file));
const COMMANDS: Command[] = CI_FILES.flatMap((file) => {
  const doc = parse(read(file)) as Workflow;
  const jobs: Job[] = doc.jobs ? Object.values(doc.jobs) : [{ steps: doc.runs?.steps }];
  return jobs.flatMap((job) =>
    (job.steps ?? []).flatMap((step, index) =>
      step.run === undefined
        ? []
        : [
            {
              file,
              step: step.name ?? `step ${index + 1}`,
              directory: path.posix.normalize(
                step["working-directory"] ??
                  job.defaults?.run?.["working-directory"] ??
                  doc.defaults?.run?.["working-directory"] ??
                  ".",
              ),
              run: step.run,
            },
          ],
    ),
  );
});

/** What a CI job can execute: the workflows, their actions, the scripts they call and the image builds. */
const CI_TEXT_FILES = [
  ...CI_FILES,
  ...files("scripts").filter((file) => !file.startsWith("scripts/perf/results/")),
  "apps/web/Dockerfile",
  "apps/worker/Dockerfile",
  "docker-compose.yml",
];

interface Lockfile {
  packages: Record<
    string,
    {
      version?: string;
      link?: boolean;
      resolved?: string;
      dependencies?: Record<string, string>;
      optionalDependencies?: Record<string, string>;
      peerDependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
    }
  >;
}
const LOCK = (JSON.parse(read("package-lock.json")) as Lockfile).packages;

/** The lockfile entry that `name` resolves to from the package at `from`, as Node walks up node_modules. */
function resolveFrom(from: string, name: string): string | undefined {
  for (let dir = from; ; ) {
    const candidate = `${dir ? `${dir}/` : ""}node_modules/${name}`;
    const entry = LOCK[candidate];
    if (entry) return entry.link ? entry.resolved : candidate;
    if (!dir) return undefined;
    const parent = dir.lastIndexOf("/node_modules/");
    dir = parent >= 0 ? dir.slice(0, parent) : "";
  }
}

/** Every lockfile entry of `name`, with the packages that depend on that very copy. */
function copies(name: string): { entry: string; version: string | undefined; dependents: string[] }[] {
  return Object.keys(LOCK)
    .filter((key) => key === `node_modules/${name}` || key.endsWith(`/node_modules/${name}`))
    .map((entry) => ({
      entry,
      version: LOCK[entry].version,
      dependents: Object.entries(LOCK)
        .filter(([key, pkg]) => {
          if (pkg.link) return false;
          const declared = { ...pkg.dependencies, ...pkg.optionalDependencies, ...pkg.peerDependencies, ...pkg.devDependencies };
          return name in declared && resolveFrom(key, name) === entry;
        })
        .map(([key]) => key)
        .sort(),
    }));
}

/** The lockfile entries a workspace installs with `npm ci --omit=dev`: its dependencies and theirs. */
function productionClosure(workspace: string): Set<string> {
  const seen = new Set<string>();
  const queue = [workspace];
  for (let key = queue.pop(); key !== undefined; key = queue.pop()) {
    if (seen.has(key)) continue;
    seen.add(key);
    const pkg = LOCK[key];
    for (const name of Object.keys({ ...pkg.dependencies, ...pkg.optionalDependencies })) {
      const next = resolveFrom(key, name);
      if (next) queue.push(next);
    }
  }
  return seen;
}

describe("mobile: CI runs no Expo tooling and builds no apps/mobile", () => {
  // `expo`, `@expo/cli`, `eas`, `eas-cli`, `metro` and `react-native` as words:
  // "export" and "metropolis" are not matches.
  const EXPO_TOOLING = /(?<![\w-])(?:expo|eas|metro|react-native)(?![\w])/i;
  const MOBILE_WORKSPACE = /apps\/mobile|@scaliahr\/mobile|dev:mobile/;
  // turbo runs a task in every workspace that has a script of that name, so the
  // tasks that reach Expo are the scripts of apps/mobile: `turbo lint` runs `expo lint`.
  const MOBILE_TASKS = Object.keys((JSON.parse(read("apps/mobile/package.json")) as { scripts: Record<string, string> }).scripts);
  // `turbo <task>`, `turbo run <task>` and `npx turbo@2 <task>`, to the end of the command.
  const TURBO = /(?:^|[\s;&|("'])turbo(?:@[^\s"']+)?["']?\s+(?:run\s+)?([\w:-]+)([^\n;&|]*)/g;
  const OTHER_WORKSPACE = /--filter[= ]@scaliahr\/(?!mobile\b)[\w-]+(?:\s|$)/;
  /** The mobile task that a shell command hands to turbo, unless a filter keeps it in another workspace. */
  function mobileTask(run: string): string | undefined {
    return [...run.matchAll(TURBO)].find(([, task, rest]) => MOBILE_TASKS.includes(task) && !OTHER_WORKSPACE.test(rest))?.[1];
  }
  const rootScripts = (JSON.parse(read("package.json")) as { scripts: Record<string, string> }).scripts;
  const MOBILE_SCRIPTS = Object.keys(rootScripts).filter((name) => mobileTask(rootScripts[name]) !== undefined);

  /** The root script of MOBILE_SCRIPTS that a CI command runs from the repository root, without `-w`. */
  function rootMobileScript(command: Command): string | undefined {
    if (command.directory !== ".") return undefined;
    return MOBILE_SCRIPTS.find((name) =>
      new RegExp(`npm\\s+(?:run(?:-script)?\\s+)?${name}(?![\\w:-])(?![^\\n;&|]*(?:\\s-w\\b|\\s--workspace\\b))`).test(command.run),
    );
  }

  it("reads the four workflows, their two actions and their commands", () => {
    expect(CI_FILES).toEqual([
      ".github/workflows/ci.yml",
      ".github/workflows/db-dev-sync.yml",
      ".github/workflows/db-drift-check.yml",
      ".github/workflows/db-remote-sync.yml",
      ".github/actions/pr-images/action.yml",
      ".github/actions/supabase-images/action.yml",
    ]);
    expect(COMMANDS.length).toBeGreaterThan(80);
    // The directory of a step comes from the job's default: the web's unit tests run in apps/web.
    expect(COMMANDS.find((c) => c.file.endsWith("ci.yml") && c.step === "Unit tests")?.directory).toBe("apps/web");
    expect(COMMANDS.find((c) => c.file.endsWith("ci.yml") && c.step === "Check forbidden strings")?.directory).toBe(".");
  });

  it("recognises the tooling and the root tasks it forbids", () => {
    for (const run of ["npx expo start", "npx @expo/cli export", "eas build --platform all", "npx eas-cli build", "npx metro build", "npx react-native bundle", "EXPO lint"]) {
      expect(run, run).toMatch(EXPO_TOOLING);
    }
    for (const run of ["export FOO=1", "ls *.export.gz", "echo metropolis", "node scripts/demo-pasada.mjs"]) {
      expect(run, run).not.toMatch(EXPO_TOOLING);
    }
    expect(MOBILE_TASKS).toEqual(["dev", "android", "ios", "lint"]);
    for (const run of ["turbo lint", "npx turbo run dev", "npx --yes turbo@2.11.17 lint --filter=@scaliahr/mobile", 'npx "turbo@${TURBO_VERSION}" dev']) {
      expect(mobileTask(run), run).toBeDefined();
    }
    for (const run of [
      "turbo dev --filter=@scaliahr/web",
      "turbo db:sync",
      "turbo build",
      'npx --yes "turbo@${TURBO_VERSION}" prune @scaliahr/web --docker',
      "node scripts/check-turbo-version.mjs",
    ]) {
      expect(mobileTask(run), run).toBeUndefined();
    }
    expect(MOBILE_SCRIPTS).toEqual(["dev", "lint", "dev:mobile"]);
    const at = (directory: string, run: string): Command => ({ file: "x.yml", step: "x", directory, run });
    expect(rootMobileScript(at(".", "npm run lint"))).toBe("lint");
    expect(rootMobileScript(at(".", "set -e\nnpm run dev && echo done"))).toBe("dev");
    expect(rootMobileScript(at(".", "npm run dev:mobile"))).toBe("dev:mobile");
    expect(rootMobileScript(at(".", "npm run lint -w @scaliahr/email"))).toBeUndefined();
    expect(rootMobileScript(at(".", "npm run db:sync"))).toBeUndefined();
    expect(rootMobileScript(at("packages/email", "npm run lint"))).toBeUndefined();
  });

  it("no workflow, action, script or image build names Expo tooling or the mobile workspace", () => {
    const named = CI_TEXT_FILES.flatMap((file) =>
      read(file)
        .split("\n")
        .flatMap((line, index) => (EXPO_TOOLING.test(line) || MOBILE_WORKSPACE.test(line) ? [`${file}:${index + 1}: ${line.trim()}`] : [])),
    );
    expect(named).toEqual([]);
  });

  it("no CI command or script hands turbo a task that apps/mobile has", () => {
    expect(COMMANDS.filter((c) => mobileTask(c.run) !== undefined).map((c) => `${c.file}: ${c.step}`)).toEqual([]);
    expect(COMMANDS.flatMap((c) => (rootMobileScript(c) ? [`${c.file}: ${c.step}: npm run ${rootMobileScript(c)}`] : []))).toEqual([]);
    expect(CI_TEXT_FILES.filter((file) => mobileTask(read(file)) !== undefined)).toEqual([]);
  });

  // CI builds with `npm run build` and `npx next build` inside each workspace it ships.
  it("apps/mobile has no build script and stays out of both image builds", () => {
    expect(MOBILE_TASKS).not.toContain("build");
    expect(read(".dockerignore").split("\n")).toContain("apps/mobile");
  });
});

describe("emails: only packages/email reaches htmlparser2 8 and domutils 3", () => {
  // html-to-text is the door to both: npm hoists the three to the root
  // node_modules, so any workspace could import them without declaring them.
  const HTML_PARSERS = ["htmlparser2", "domutils", "html-to-text"];
  const IMPORT = new RegExp(`(?:\\bfrom\\s*|\\bimport\\s*\\(?\\s*|\\brequire\\s*\\(\\s*)["'\`](?:${HTML_PARSERS.join("|")})(?:/[^"'\`]*)?["'\`]`);
  const SELF = "apps/web/__tests__/scripts/npm-audit-open-findings.test.ts";
  const SOURCES = files("apps", "packages", "scripts").filter(
    (file) => /\.(?:[cm]?[jt]s|[jt]sx)$/.test(file) && !file.startsWith("packages/email/") && file !== SELF,
  );

  it("recognises an import of the three packages", () => {
    for (const line of [
      'import { parseDocument } from "htmlparser2";',
      "import * as domutils from 'domutils'",
      'const { convert } = require("html-to-text");',
      'const parser = await import("htmlparser2/lib/Parser");',
      'import "domutils";',
    ]) {
      expect(line, line).toMatch(IMPORT);
    }
    for (const line of ['import { render } from "@scaliahr/email/render";', "// htmlparser2 parses the HTML of the email", 'const name = "domutils";']) {
      expect(line, line).not.toMatch(IMPORT);
    }
  });

  it("no source file outside packages/email imports them", () => {
    expect(SOURCES.length).toBeGreaterThan(500);
    expect(SOURCES.some((file) => file.startsWith("apps/worker/src/"))).toBe(true);
    expect(SOURCES.filter((file) => IMPORT.test(read(file)))).toEqual([]);
  });

  it("no workspace other than packages/email declares them or @react-email", () => {
    const workspaces = Object.keys(LOCK).filter((key) => key !== "" && !key.includes("node_modules"));
    expect(workspaces).toEqual(["apps/mobile", "apps/web", "apps/worker", "packages/email", "packages/shared", "packages/storage"]);
    const declaring = ["", ...workspaces].filter((key) => {
      const pkg = LOCK[key];
      const declared = Object.keys({ ...pkg.dependencies, ...pkg.optionalDependencies, ...pkg.peerDependencies, ...pkg.devDependencies });
      return declared.some((name) => HTML_PARSERS.includes(name) || name.startsWith("@react-email/"));
    });
    expect(declaring).toEqual(["packages/email"]);
  });

  // One chain, from packages/email down: a second dependent of any link (a
  // sanitizer or a scraper that brings htmlparser2, say) would put the open
  // advisories in reach of other code. With domutils at 4.1 or later the
  // advisories are closed and this test goes with them.
  it("the lockfile holds one copy of each, reached only through @react-email", () => {
    const chain = (name: string) => copies(name).map(({ entry, dependents }) => ({ entry, dependents }));
    expect(chain("domutils")).toEqual([{ entry: "node_modules/domutils", dependents: ["node_modules/htmlparser2"] }]);
    expect(chain("htmlparser2")).toEqual([{ entry: "node_modules/htmlparser2", dependents: ["node_modules/html-to-text"] }]);
    expect(chain("html-to-text")).toEqual([{ entry: "node_modules/html-to-text", dependents: ["node_modules/@react-email/render"] }]);
    expect(chain("@react-email/render")).toEqual([
      { entry: "node_modules/@react-email/render", dependents: ["node_modules/@react-email/components"] },
    ]);
    expect(chain("@react-email/components")).toEqual([{ entry: "node_modules/@react-email/components", dependents: ["packages/email"] }]);
  });
});

describe("Prisma CLI: in neither production image", () => {
  const PRISMA_CLI = ["prisma", "@prisma/config", "effect", "deepmerge-ts"];
  const STEP = "No Prisma CLI in the web or worker image";
  const ci = parse(read(".github/workflows/ci.yml")) as { jobs: Record<string, { steps: Step[] }> };
  const steps = ci.jobs.images.steps;
  const step = steps.find((s) => s.name === STEP);
  const tmp = mkdtempSync(path.join(tmpdir(), "prisma-cli-"));
  afterAll(() => rmSync(tmp, { recursive: true, force: true }));

  it("CI searches both built images before they leave the job", () => {
    expect(step?.run).toContain("for image in scaliahr-web:local scaliahr-worker:local; do");
    // As root, like the D44 search: the image's own user cannot read every folder.
    expect(step?.run).toContain('docker run --rm --user 0 --entrypoint sh "$image" -c');
    expect(step?.run).toMatch(/if \[ -n "\$found" \]; then\n\s+echo "::error::[^\n]*\n\s+echo "\$found"\n\s+exit 1\n/);
    const names = steps.map((s) => s.name);
    expect(names.indexOf("Build the web and worker images (npm run local:up -- --build-only)")).toBeGreaterThanOrEqual(0);
    expect(names.indexOf(STEP)).toBeGreaterThan(names.indexOf("Build the web and worker images (npm run local:up -- --build-only)"));
    expect(names.indexOf(STEP)).toBeLessThan(names.indexOf("The images, for the e2e shards and the docker job (D72)"));
  });

  // The step's own find, run here on a folder instead of the image's root.
  it("its search finds the CLI's four packages and not the Prisma client", () => {
    const find = /-c '(find \/ [^']+)'/.exec(step?.run ?? "")?.[1];
    expect(find).toBeDefined();
    const planted = ["app/node_modules/prisma", "app/node_modules/@prisma/config", "app/apps/web/node_modules/effect", "node_modules/deepmerge-ts"];
    const allowed = ["app/node_modules/@prisma/client", "app/node_modules/.prisma/client", "app/node_modules/prisma-extension", "app/prisma"];
    for (const dir of [...planted, ...allowed]) mkdirSync(path.join(tmp, dir), { recursive: true });
    const found = spawnSync("sh", ["-c", (find as string).replace("find / ", 'find "$0" '), tmp], { encoding: "utf-8" });
    expect(found.status, found.stderr).toBe(0);
    expect(found.stdout.trim().split("\n").sort()).toEqual(planted.map((dir) => path.join(tmp, dir)).sort());
  });

  // The worker image installs with `npm ci --omit=dev`; the web image is the
  // traced standalone, which only the step above can read.
  it("the worker's production dependencies do not include the CLI", () => {
    const closure = productionClosure("apps/worker");
    expect(closure.size).toBeGreaterThan(50);
    expect(closure.has("node_modules/pg-boss")).toBe(true);
    for (const name of PRISMA_CLI) {
      expect(copies(name).length, name).toBeGreaterThan(0);
      expect(copies(name).filter(({ entry }) => closure.has(entry)), name).toEqual([]);
    }
  });
});

describe("Vitest 3: CI runs it without a listening server", () => {
  // --ui and --api start an HTTP server; browser mode starts one and a browser.
  const SERVER_FLAG = /--(?:ui|api|browser)\b/;
  const CONFIGS = files("apps", "packages").filter((file) => /(?:^|\/)vitest(?:\.[\w-]+)?\.config\.[cm]?[jt]s$/.test(file));

  it("every CI command that runs vitest is `vitest run`, without a server flag", () => {
    const lines = COMMANDS.flatMap((c) => c.run.split("\n").filter((line) => /\bvitest\b/.test(line)).map((line) => line.trim()));
    expect(lines.length).toBeGreaterThanOrEqual(4);
    expect(lines.filter((line) => !/^npx vitest run(?:\s|$)/.test(line) || SERVER_FLAG.test(line))).toEqual([]);
  });

  it("no script of a workspace or of scripts/ gives vitest a server flag", () => {
    expect("vitest --ui").toMatch(SERVER_FLAG);
    expect("vitest run --api.port=51204").toMatch(SERVER_FLAG);
    expect("vitest --browser=chromium").toMatch(SERVER_FLAG);
    expect("vitest run --config vitest.integration.config.ts").not.toMatch(SERVER_FLAG);
    const manifests = files("apps", "packages").filter((file) => /^(?:apps|packages)\/[^/]+\/package\.json$/.test(file));
    const scripts = ["package.json", ...manifests].flatMap((file) =>
      Object.entries((JSON.parse(read(file)) as { scripts?: Record<string, string> }).scripts ?? {}).map(([name, run]) => ({ at: `${file}: ${name}`, run })),
    );
    const shell = CI_TEXT_FILES.filter((file) => file.startsWith("scripts/")).flatMap((file) =>
      read(file)
        .split("\n")
        .map((run, index) => ({ at: `${file}:${index + 1}`, run })),
    );
    const vitest = [...scripts, ...shell].filter(({ run }) => /\bvitest\b/.test(run));
    expect(vitest.length).toBeGreaterThanOrEqual(7);
    expect(vitest.filter(({ run }) => SERVER_FLAG.test(run)).map(({ at }) => at)).toEqual([]);
  });

  it("no vitest config turns on the UI, the API server or browser mode", () => {
    expect(CONFIGS).toEqual([
      "apps/web/vitest.config.ts",
      "apps/web/vitest.integration.config.ts",
      "apps/worker/vitest.config.ts",
      "apps/worker/vitest.integration.config.ts",
      "packages/email/vitest.config.ts",
      "packages/storage/vitest.config.ts",
    ]);
    expect(CONFIGS.filter((file) => /\b(?:ui|api|browser)\s*:/.test(read(file)))).toEqual([]);
  });

  it("the packages those modes need are not installed", () => {
    const installed = Object.keys(LOCK).filter((key) => /node_modules\/@vitest\/(?:ui|browser)(?:-|$)/.test(key));
    expect(installed).toEqual([]);
  });
});
