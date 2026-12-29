import { describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { parse } from "yaml";

/**
 * npm audit, 2026-12-23 (docs/ROADMAP.md, «Tabla de cumplimiento», row «Cadena
 * de suministro de npm»). Five groups of findings stay open because their fix
 * is a major version or does not exist yet. Each stays open on a
 * condition, listed below, on where the vulnerable code is installed, runs
 * or listens, or on what it reads, and these tests fail when one of those
 * conditions stops holding in one of the forms they read:
 *  - mobile (Expo 52): CI runs no Expo tooling and builds no apps/mobile;
 *  - emails (htmlparser2 8 and domutils 3): only packages/email reaches them,
 *    and only with the HTML its own JSX renders (a tenant's text, the body
 *    of a notification for one, enters that JSX as a text child, which React
 *    escapes, as it does the attribute values; no test here looks at where
 *    they come from);
 *  - Prisma CLI (deepmerge-ts 7): it is in neither production image (CI
 *    and the build stage of the web image do run it);
 *  - Vitest 3: CI runs it without a listening server (--ui, --api, browser mode).
 *  - the postcss inside next (added on 2026-12-29): Next runs it on the
 *    repository's CSS and the CSS it imports from npm packages (`tailwindcss`),
 *    with the one plugin apps/web/postcss.config.mjs names; no code of ours
 *    that ships or that CI runs outside the tests imports postcss, and the
 *    copies with an advisory are the ones next and @expo/metro-config pin.
 * What npm audit itself reports is compared with a list by
 * scripts/check-npm-audit.mjs (check-npm-audit.test.ts), not here.
 * These tests read text: the end of that ROADMAP row lists the forms the reviews
 * found that they do not see, and the list is not complete.
 */

const REPO = path.resolve(__dirname, "../../../..");
const read = (file: string) => readFileSync(path.join(REPO, file), "utf-8");

/** Every file under the given folders of the repository, without the entries named like the folders npm, a build or a test run writes, at any depth. */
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
  if?: unknown;
  shell?: unknown;
  "continue-on-error"?: unknown;
  run?: string;
  "working-directory"?: string;
}
interface RunDefaults {
  defaults?: { run?: { shell?: unknown; "working-directory"?: string } };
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
    (job.steps ?? []).flatMap((step, index) => {
      if (step.run === undefined) return [];
      const directory =
        step["working-directory"] ?? job.defaults?.run?.["working-directory"] ?? doc.defaults?.run?.["working-directory"] ?? ".";
      // "./" and "apps/web/" are "." and "apps/web".
      return [{ file, step: step.name ?? `step ${index + 1}`, directory: path.posix.normalize(directory).replace(/\/$/, "") || ".", run: step.run }];
    }),
  );
});

/**
 * The text files of CI that the checks read whole: the workflows, their
 * actions, the files of scripts/ that `files` reads (saved results such as
 * scripts/perf/results among them) and the image builds, which are the Dockerfiles of apps/, packages/
 * and load/ (a file whose name begins with `Dockerfile` or holds `.Dockerfile`;
 * today apps/web/Dockerfile and apps/worker/Dockerfile) and the compose file. The scripts of the package.json files are read apart, from MANIFESTS.
 */
const SCRIPT_FILES = files("scripts");
const isDockerfile = (file: string) => /(?:^|\/)(?:[^/]*\.)?Dockerfile[^/]*$/.test(file);
const CI_TEXT_FILES = [...CI_FILES, ...SCRIPT_FILES, ...files("apps", "packages", "load").filter(isDockerfile), "docker-compose.yml"];

/** The scripts of the root package.json and of each workspace's. */
const MANIFESTS = ["package.json", ...files("apps", "packages").filter((file) => /^(?:apps|packages)\/[^/]+\/package\.json$/.test(file))];
const isJs = (file: string) => /\.[cm]?[jt]sx?$/.test(file);
// In a JavaScript file and in a Dockerfile's exec form, two string literals
// separated by a comma (and an optional `[`, on one line or on several) become
// one text with a space between them, so the command of
// `execFileSync("npx", ["vitest", "run"])` reads as `npx vitest run`. Line
// comments and one-line block comments (`/* once */`, `/*once*/`: spaces
// inside the delimiters, or one word) go first, and `=>` is not a
// redirection. Not read: what follows ` //` inside a string, what lies
// between ` /* ` and ` */` inside a string, and a command whose word and
// arguments sit in different fields of an object.
const joinArguments = (text: string) =>
  text
    .replace(/(^|[\s,])\/\/.*$/gm, "$1")
    .replace(/(^|[\s,([])\/\*(?:\s.*?\s|[\w*-]*)\*\//gm, "$1")
    .replace(/=>/g, " ")
    .replace(/(["'`])\s*,\s*\[?\s*["'`]/g, " ")
    .replace(/[[\]]/g, " ");
/** A JavaScript file or a Dockerfile with its argument lists joined; any other file as it is. */
const shellOf = (file: string) => (isJs(file) || isDockerfile(file) ? joinArguments(read(file)) : read(file));
const scriptsOf = (file: string) => (JSON.parse(read(file)) as { scripts?: Record<string, string> }).scripts ?? {};

/**
 * The commands of a shell text: `\` continuations joined, comments and
 * redirections dropped, and each line split at `;`, `&`, `|` and parentheses
 * outside quotes. What a `$(...)` or a pair of backticks runs is a command of
 * its own, and `$()` stands in its place. Quotes are read within one line: a
 * quoted text that spans lines (a multi-line `bash -c '...'`) and the body of
 * a heredoc are read line by line, each line as commands.
 */
function commandsOf(text: string): string[] {
  const commands: string[] = [];
  // A GitHub expression is one word, whatever operators it holds.
  const lines = text.replace(/\$\{\{[\s\S]*?\}\}/g, "${{}}").replace(/[ \t]*\\\r?\n[ \t]*/g, " ").split(/\r?\n/);
  for (const line of lines) {
    let i = 0;
    /** Reads up to the `)` or the backtick that closes a substitution, or to the end of the line. */
    const readUntil = (close?: ")" | "`"): void => {
      let current = "";
      let inDouble = false;
      let depth = 0;
      // Where the target of a redirection starts in `current`: it goes when its word ends.
      let target: number | undefined;
      const endWord = () => {
        if (target !== undefined) current = current.slice(0, target);
        target = undefined;
      };
      const end = () => {
        endWord();
        if (current.trim() !== "") commands.push(current.trim().replace(/[ \t]+/g, " "));
        current = "";
      };
      for (; i < line.length; i++) {
        const char = line[i];
        if (char === "\\" && i + 1 < line.length) {
          current += char + line[++i];
        } else if (char === "$" && line[i + 1] === "(") {
          i += 2;
          readUntil(")");
          current += "$()";
        } else if (char === "`") {
          if (close === "`") return end();
          i++;
          readUntil("`");
          current += "$()";
        } else if (char === '"') {
          inDouble = !inDouble;
          current += char;
        } else if (inDouble) {
          current += char;
        } else if (char === "'") {
          const closing = line.indexOf("'", i + 1);
          current += line.slice(i, closing < 0 ? line.length : closing + 1);
          i = closing < 0 ? line.length : closing;
        } else if (char === " " || char === "\t") {
          endWord();
          current += char;
        } else if (char === "#" && /(?:^|\s)$/.test(current)) {
          i = line.length;
        } else if (char === "<" || char === ">" || (char === "&" && line[i + 1] === ">")) {
          // `2>&1`, `> "$out"`, `<<'EOF'`: the descriptor and the operator are dropped here; the target, the next word, when that word ends.
          endWord();
          current = current.replace(/(^|\s)\d+$/, "$1") + " ";
          while (i + 1 < line.length && "<>&".includes(line[i + 1])) i++;
          while (line[i + 1] === " " || line[i + 1] === "\t") i++;
          target = current.length;
        } else if (char === "(") {
          depth++;
          end();
        } else if (char === ")") {
          if (depth === 0 && close === ")") return end();
          depth = Math.max(depth - 1, 0);
          end();
        } else if (char === ";" || char === "&" || char === "|") {
          end();
        } else {
          current += char;
        }
      }
      end();
    };
    readUntil();
  }
  return commands;
}
// `lint` of `"lint",` and of `lint";`: the quotes, and what a line of JavaScript leaves after them.
const unquoted = (word: string) => word.replace(/^["'`]+|["'`,;}]+$/g, "");

interface NpmRun {
  /** The script: `lint` of `npm run lint`, `test` of `npm test`. */
  name: string;
  /** --workspaces: the script runs in every workspace that has it. */
  everyWorkspace: boolean;
  /** The values of -w and --workspace. */
  workspaces: string[];
  /** The value of --prefix or -C: the folder npm runs in. */
  prefix?: string;
}
// npm options that take a value as the next word: it is not the verb.
const NPM_VALUE_FLAG = /^(?:--loglevel|--cache|--userconfig|--globalconfig|--registry|--tag|--script-shell)$/;
/**
 * The npm scripts a shell text runs with `npm run`, `run-script`, `test` (or
 * `t`), `start`, `stop` or `restart`, with flags, the options above, -w and
 * --prefix (or -C) before or after the verb and the name. Any other option is
 * read as a flag without a value: `npm --omit dev run lint` is not seen. A
 * command with `npm` in it more than once is read once from each.
 */
function npmRuns(text: string): NpmRun[] {
  return commandsOf(text).flatMap((command) => {
    const starts = [...command.matchAll(/(?:^|[\s("'`/])npm\s+/g)];
    return starts.flatMap((start, n) => npmRun(command.slice(start.index + start[0].length, starts[n + 1]?.index)));
  });
}
function npmRun(args: string): NpmRun[] {
  const words = args.split(/\s+/).map(unquoted);
  // What follows `--` goes to the script, not to npm.
  const own = words.includes("--") ? words.slice(0, words.indexOf("--")) : words;
  const workspaces: string[] = [];
  const positional: string[] = [];
  let prefix: string | undefined;
  let everyWorkspace = false;
  for (let i = 0; i < own.length; i++) {
    if (!own[i].startsWith("-")) {
      positional.push(own[i]);
      continue;
    }
    // `--prefix=apps/web` and `--prefix apps/web`.
    const equals = own[i].indexOf("=");
    const flag = equals < 0 ? own[i] : own[i].slice(0, equals);
    const value = () => (equals < 0 ? (own[++i] ?? "") : own[i].slice(equals + 1));
    if (flag === "-w" || flag === "--workspace") workspaces.push(value());
    else if (flag === "--prefix" || flag === "-C") prefix = value();
    else if (/^(?:--workspaces|--ws|-ws)$/.test(flag)) everyWorkspace = equals < 0 || value() !== "false";
    else if (NPM_VALUE_FLAG.test(flag)) value();
  }
  const [verb, script] = positional;
  const name = verb === "run" || verb === "run-script" ? script : verb === "t" ? "test" : ["test", "start", "stop", "restart"].includes(verb) ? verb : undefined;
  return name === undefined ? [] : [{ name, everyWorkspace, workspaces, prefix }];
}

// `turbo`, `npx turbo@2`, `./node_modules/.bin/turbo` and `npm exec turbo --`, with the rest of the command.
const TURBO = /(?:^|[\s"'`/=])turbo(?:@[^\s"'`]+)?["'`]?(?=\s|$)(.*)$/;
/** What a command hands to turbo, up to `--` (the rest goes to the tasks), or nothing when it does not run turbo. */
function turboWords(command: string): string[] | undefined {
  const rest = TURBO.exec(command)?.[1];
  if (rest === undefined) return undefined;
  const all = rest.trim().split(/\s+/).map(unquoted);
  // In `npm exec turbo -- lint` the first `--` is npm's own.
  const words = all[0] === "--" ? all.slice(1) : all;
  return words.includes("--") ? words.slice(0, words.indexOf("--")) : words;
}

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

/**
 * An upper bound, computed from the lockfile, of what a workspace installs
 * with `npm ci --omit=dev`: its dependencies and theirs, and every peer of
 * those packages that the lockfile holds, optional or not.
 */
function productionClosure(workspace: string): Set<string> {
  const seen = new Set<string>();
  const queue = [workspace];
  for (let key = queue.pop(); key !== undefined; key = queue.pop()) {
    if (seen.has(key)) continue;
    seen.add(key);
    const pkg = LOCK[key];
    for (const name of Object.keys({ ...pkg.dependencies, ...pkg.optionalDependencies, ...pkg.peerDependencies })) {
      const next = resolveFrom(key, name);
      if (next) queue.push(next);
    }
  }
  return seen;
}

describe("mobile: CI runs no Expo tooling and builds no apps/mobile", () => {
  // `expo`, `@expo/cli`, `create-expo-app`, `eas`, `eas-cli`, `metro` and
  // `react-native` as words: "export" and "metropolis" are not matches.
  const EXPO_TOOLING = /(?<![\w])(?:expo|eas|metro|react-native)(?![\w])/i;
  const MOBILE_WORKSPACE = /apps\/mobile|@scaliahr\/mobile|dev:mobile/;
  // turbo runs a task in every workspace that has a script of that name, so the
  // tasks that reach Expo are the scripts of apps/mobile: `turbo lint` runs `expo lint`.
  const MOBILE_TASKS = Object.keys(scriptsOf("apps/mobile/package.json"));

  /** The mobile task among those a shell text hands to turbo, unless every filter names another workspace. */
  function mobileTask(text: string): string | undefined {
    for (const command of commandsOf(text)) {
      const words = turboWords(command);
      if (words === undefined) continue;
      // `turbo prune <workspace>` only copies files.
      if (words.find((word) => !word.startsWith("-")) === "prune") continue;
      const filters = words.flatMap((word, i) =>
        word.startsWith("--filter=") ? [word.slice("--filter=".length)] : word === "--filter" || word === "-F" ? [words[i + 1] ?? ""] : [],
      );
      if (filters.length > 0 && filters.every((filter) => /^@scaliahr\/(?!mobile$)[\w-]+$/.test(filter))) continue;
      // A word that a GitHub expression writes could be any task.
      const task = words.find((word) => MOBILE_TASKS.includes(word) || (!word.startsWith("-") && word.includes("${{")));
      if (task !== undefined) return task;
    }
    return undefined;
  }

  /** Whether an npm script run from `directory` ends in a script of apps/mobile. */
  function reachesMobile(run: NpmRun, directory: string): boolean {
    // A name that a GitHub expression writes (`npm run ${{ matrix.script }}`) could be any script.
    const named = (scripts: string[]) => scripts.includes(run.name) || run.name.includes("${{");
    if (run.everyWorkspace) return named(MOBILE_TASKS);
    // `-w apps` is every workspace under apps/.
    if (run.workspaces.length > 0) return named(MOBILE_TASKS) && run.workspaces.some((w) => /^(?:\.\/)?apps\/?$|mobile/.test(w));
    // A folder that is not a plain relative path (an absolute one, a variable, a GitHub expression) could be the root or apps/mobile.
    const plain = (folder: string) => /^[\w./-]+$/.test(folder) && !folder.startsWith("/");
    if (!plain(directory) || (run.prefix !== undefined && !plain(run.prefix))) return named(MOBILE_TASKS) || named(MOBILE_SCRIPTS);
    // --prefix moves npm to another folder.
    const from = path.posix.normalize(path.posix.join(directory, run.prefix ?? "")).replace(/\/$/, "") || ".";
    if (from === "apps/mobile") return named(MOBILE_TASKS);
    return from === "." && named(MOBILE_SCRIPTS);
  }

  // The root scripts that reach apps/mobile: through turbo, by naming Expo's
  // tooling or the workspace, or by running another of these scripts.
  const rootScripts = scriptsOf("package.json");
  const MOBILE_SCRIPTS: string[] = [];
  for (let grew = true; grew; ) {
    grew = false;
    for (const [name, body] of Object.entries(rootScripts)) {
      if (MOBILE_SCRIPTS.includes(name)) continue;
      if (mobileTask(body) === undefined && !EXPO_TOOLING.test(body) && !MOBILE_WORKSPACE.test(body) && !npmRuns(body).some((run) => reachesMobile(run, "."))) continue;
      MOBILE_SCRIPTS.push(name);
      grew = true;
    }
  }

  /**
   * The mobile script that a shell text reaches through npm, run from
   * `directory` or from the folder the `cd`s before it lead to.
   */
  function mobileScript(text: string, directory: string): string | undefined {
    let moved = directory;
    for (const command of commandsOf(text)) {
      // `cd x`, `cd -P x`, `cd -- x`, `then cd x`, `{ cd x`.
      const cd = /^(?:(?:then|do|else|\{|!)\s+)*cd(?:\s+(?:-[LP]|--))*(?:\s+(.+))?$/.exec(command);
      const to = unquoted(cd?.[1] ?? "");
      // A `cd` to a plain relative folder goes there. Any other target (`cd -` among them), and a `cd`
      // inside a longer command (`sh -c 'cd x && npm run y'`), leaves an unknown folder.
      if (cd) moved = /^[\w./-]+$/.test(to) && to !== "-" && !to.startsWith("/") && !/[^\w./-]/.test(moved) ? path.posix.join(moved, to) : "$";
      else if (/(?:^|[\s"'`])cd\s/.test(command)) moved = "$";
      const run = npmRuns(command).find((run) => reachesMobile(run, directory) || reachesMobile(run, moved));
      if (run !== undefined) return run.name;
    }
    return undefined;
  }

  it("reads the five workflows, their two actions and their commands", () => {
    expect(CI_FILES).toEqual([
      ".github/workflows/ci.yml",
      ".github/workflows/db-dev-sync.yml",
      ".github/workflows/db-drift-check.yml",
      ".github/workflows/db-remote-sync.yml",
      ".github/workflows/npm-audit.yml",
      ".github/actions/pr-images/action.yml",
      ".github/actions/supabase-images/action.yml",
    ]);
    expect(COMMANDS.length).toBeGreaterThan(80);
    // The other lists the checks read: a pattern that stopped matching would leave a check with nothing to read.
    expect(CI_TEXT_FILES).toEqual(
      expect.arrayContaining(["apps/web/Dockerfile", "apps/worker/Dockerfile", "docker-compose.yml", "scripts/run-integration-tests.sh", "scripts/local-up.sh", "scripts/d56-ab.mjs", "scripts/perf/route-cpu.sh"]),
    );
    expect(MANIFESTS).toEqual([
      "package.json",
      "apps/mobile/package.json",
      "apps/web/package.json",
      "apps/worker/package.json",
      "packages/email/package.json",
      "packages/shared/package.json",
      "packages/storage/package.json",
    ]);
    // The directory of a step comes from the job's default: the web's unit tests run in apps/web.
    expect(COMMANDS.find((c) => c.file.endsWith("ci.yml") && c.step === "Unit tests")?.directory).toBe("apps/web");
    expect(COMMANDS.find((c) => c.file.endsWith("ci.yml") && c.step === "Check forbidden strings")?.directory).toBe(".");
    expect(commandsOf("set -e\nnpx vitest run \\\n  --config x.ts && echo done # a comment\n# a comment\n(a | b); c>d 2>&1 e; f \"$(g 'h)' | i)\" j; k \"l # (m) & n\" o")).toEqual([
      "set -e",
      "npx vitest run --config x.ts",
      "echo done",
      "a",
      "b",
      "c e",
      "g 'h)'",
      "i",
      'f "$()" j',
      'k "l # (m) & n" o',
    ]);
    // A redirection and its whole target are dropped (a `$()` in the target is still read), and a quote left open ends with its line.
    expect(commandsOf('a > "$(mktemp)" b\nread -r c <<<"$(cat f)"\nd >> "$RUNNER_TEMP/x y" e\ncat <<EOF\nit\'s here\nEOF\nbash -c \'\n  f g\n\'\nh ${{ matrix.w || 2 }} i')).toEqual([
      "mktemp",
      "a b",
      "cat f",
      "read -r c",
      "d e",
      "cat",
      "it's here",
      "EOF",
      "bash -c '",
      "f g",
      "'",
      "h ${{}} i",
    ]);
  });

  it("recognises the tooling and the turbo tasks it forbids", () => {
    for (const run of ["npx expo start", "npx @expo/cli export", "eas build --platform all", "npx eas-cli build", "npx metro build", "npx react-native bundle", "EXPO lint", "npx create-expo-app x"]) {
      expect(run, run).toMatch(EXPO_TOOLING);
    }
    for (const run of ["export FOO=1", "ls *.export.gz", "echo metropolis", "node scripts/demo-pasada.mjs"]) {
      expect(run, run).not.toMatch(EXPO_TOOLING);
    }
    expect(MOBILE_TASKS).toEqual(["dev", "android", "ios", "lint"]);
    for (const run of [
      "turbo lint",
      "npx turbo run dev",
      "npx turbo run build lint",
      "turbo run typecheck test lint",
      "npx turbo --no-daemon lint",
      "turbo run --concurrency=1 lint",
      "turbo run \\\n  build \\\n  lint",
      "./node_modules/.bin/turbo lint",
      "npm exec turbo -- lint",
      'npx "turbo@${TURBO_VERSION}" dev',
      "npx --yes turbo@2.11.17 lint --filter=@scaliahr/mobile",
      "turbo dev --filter=@scaliahr/web --filter=@scaliahr/mobile",
      "turbo lint --filter=./apps/*",
      "cd /repo && turbo lint",
      "(cd /repo && turbo lint)",
      'out="$(turbo lint)"',
      "turbo lint>out.txt",
      "turbo lint -- --filter=@scaliahr/web",
      "turbo lint # --filter=@scaliahr/web",
      'turbo run build --concurrency="$(nproc)" lint',
      'turbo run --cache-dir="$(pwd)/.cache" lint',
      "turbo run build 2>&1 lint",
      "npx turbo run build --concurrency=${{ matrix.c || 1 }} lint",
      'echo x >> "$RUNNER_TEMP/a b"\nnpx turbo lint\necho done',
      "docker run --rm x sh -c '\n  turbo lint\n'\necho done",
    ]) {
      expect(mobileTask(run), run).toBeDefined();
    }
    for (const run of [
      "turbo dev --filter=@scaliahr/web",
      "turbo --filter=@scaliahr/web lint",
      "turbo lint -F @scaliahr/web -F @scaliahr/worker",
      "turbo db:sync",
      "turbo build",
      'npx --yes "turbo@${TURBO_VERSION}" prune @scaliahr/web --docker',
      "node scripts/check-turbo-version.mjs",
      "cat turbo.json",
      "turbo build -- lint",
    ]) {
      expect(mobileTask(run), run).toBeUndefined();
    }
    for (const js of [
      "spawn('npx', ['turbo', 'run', 'build', 'lint']);",
      'execSync("npx turbo run build lint", { stdio: "inherit" });',
      'spawnSync("npx", [\n  "turbo",\n  "run",\n  "lint",\n], { stdio: "inherit" });',
    ]) {
      expect(mobileTask(joinArguments(js)), js).toBe("lint");
    }
    // A task that depends on another runs it too: none may pull in a task of apps/mobile.
    const graph = (JSON.parse(read("turbo.json")) as { tasks: Record<string, { dependsOn?: string[] }> }).tasks;
    expect(Object.keys(graph)).toContain("build");
    const pulled = Object.entries(graph).filter(([, task]) => (task.dependsOn ?? []).some((name) => MOBILE_TASKS.includes(name.replace(/^\^/, "").split("#").pop() ?? "")));
    expect(pulled.map(([name]) => name)).toEqual([]);
  });

  it("recognises the npm scripts that reach apps/mobile", () => {
    expect(MOBILE_SCRIPTS).toEqual(["dev", "lint", "dev:mobile"]);
    for (const run of [
      "npm run lint",
      "set -e\nnpm run dev && echo done",
      "npm run dev:mobile",
      "npm run -s lint",
      "npm run --if-present lint",
      "npm --silent run lint",
      "npm run-script lint",
      "npm run lint -- --fix",
      "npm run lint --workspaces --if-present",
      "npm --workspaces run ios",
      "npm run android -ws",
      "npm run lint -w apps",
      "npm -w ./apps/mobile run ios",
      "(cd . && npm run lint)",
      "npm run lint>out.txt",
      "npm run lint&",
      "npm --prefix . run lint",
      "npm --prefix=apps/mobile run android",
      "npm -C apps/mobile run ios",
      'npm --prefix "$GITHUB_WORKSPACE" run lint',
      "npm --loglevel silent run lint",
      "npm run lint --loglevel=error",
      'npm --prefix "$(pwd)" run lint',
      'npm --prefix "$(git rev-parse --show-toplevel)" run lint',
      'echo "step # 1" && npm run lint',
      'echo "a (b" && npm run lint',
      'read -r a <<<"$(cat f)"\nnpm run lint\necho done',
      'echo x > "$(mktemp)"\nnpm run lint\necho done',
      "cat <<EOF\nit's a note\nEOF\nnpm run lint\necho done",
      "bash -c '\n  npm run lint\n'\necho done",
      "psql x <<'SQL'\n  -- don't\nSQL\nnpm run lint\necho ok",
      "./node_modules/.bin/npm run lint",
      "/usr/bin/npm run lint",
      "npm run android --workspaces=true",
      'bash -c "\n  x\n"; npm run db:sync; npm run lint',
    ]) {
      expect(mobileScript(run, "."), run).toBeDefined();
    }
    for (const run of ["npm run lint -w @scaliahr/email", "npm -w @scaliahr/worker run test:integration", "npm run db:sync", "npm run build --workspaces", "npm ci", "npm run local:up -- lint", "npm --prefix apps/web run lint"]) {
      expect(mobileScript(run, "."), run).toBeUndefined();
    }
    for (const js of [
      'spawnSync("npm", ["run", "lint"]);',
      'execSync("npm run lint", { stdio: "inherit" });',
      'spawnSync("npm", [\n  "run",\n  "lint",\n]);',
      'execFileSync("npm", ["run", "lint", ...extra], { stdio: "inherit" });',
      'spawnSync("npm", [\n  "run", // once\n  "lint",\n]);',
      'const run = () => "npm run lint";',
      'const job = { cmd: "npm run lint" };',
      'RUN ["npm", "run", "lint"]',
      'spawnSync("npm", ["run", /* once */ "lint"]);',
      'spawnSync("npm", ["run", /*once*/ "lint"]);',
      'execSync("rm -rf /*.tmp && npm run lint && ls */");',
      'for (const s of ["npm ci", "npm run lint"]) execSync(s);',
      'const steps = [\n  "npm run db:sync",\n  "npm run lint",\n];',
    ]) {
      expect(mobileScript(joinArguments(js), "."), js).toBe("lint");
    }
    expect(npmRuns("npm start && npm restart -w @scaliahr/web; npm t").map((run) => run.name)).toEqual(["start", "restart", "test"]);
    // Inside a workspace, `npm run lint` is that workspace's own script.
    expect(mobileScript("npm run lint", "packages/email")).toBeUndefined();
    expect(mobileScript("npm run lint --workspaces", "packages/email")).toBe("lint");
    expect(mobileScript("npm --prefix ../.. run lint", "apps/web")).toBe("lint");
    expect(mobileScript("npm --prefix ../mobile run ios", "apps/web")).toBe("ios");
    expect(mobileScript('npm --prefix "$GITHUB_WORKSPACE/apps/mobile" run android', ".")).toBe("android");
    expect(mobileScript("npm run ios", "${{ matrix.dir }}")).toBe("ios");
    // The folder after a `cd` and the starting folder are both read: a subshell's `cd` may not last.
    expect(mobileScript("cd ../mobile && npm run lint", "apps/web")).toBe("lint");
    for (const moving of [
      "cd -P ../mobile && npm run lint",
      "cd -- ../mobile && npm run lint",
      "if [ -d ../mobile ]; then cd ../mobile && npm run lint; fi",
      "{ cd ../mobile && npm run lint; }",
      'cd "../my dir" && npm run lint',
      "sh -c 'cd ../mobile && npm run lint'",
      'for d in ../*; do cd "$d" && npm run android --if-present; done',
    ]) {
      expect(mobileScript(moving, "apps/web"), moving).toBeDefined();
    }
    expect(mobileScript("cd ../.. && npm run lint", "apps/web")).toBe("lint");
    expect(mobileScript('cd "$ROOT"\nnpm run android', "apps/web")).toBe("android");
    expect(mobileScript("(cd apps/web && npm ci)\nnpm run lint", ".")).toBe("lint");
    expect(mobileScript("cd ../worker && npm run lint", "apps/web")).toBeUndefined();
    expect(mobileScript("cd - && npm run lint", "apps/web")).toBe("lint");
    expect(mobileScript('npm --prefix "$ROOT" run check:forbidden', "apps/web")).toBeUndefined();
  });

  it("no workflow, action, script or image build names Expo tooling or the mobile workspace", () => {
    // A comment may name them: a line that is only a comment runs nothing. `*)` in a shell script is a case arm,
    // and in JavaScript a line that begins with `/*` or like the middle line of a block comment (`*`) and has
    // code after its `*/` is code. A line that begins with `//` is a comment to its end.
    const comment = (file: string) => (isJs(file) ? /^\s*(?:\/\/|\/\*(?:(?!\*\/).)*(?:\*\/\s*)?$|\*(?!\/)(?:(?!\*\/).)*(?:\*\/\s*)?$|\*\/\s*$)/ : /^\s*#/);
    expect(' */ execSync("npx expo export");').not.toMatch(comment("scripts/x.mjs"));
    expect(' * done */ execSync("npx expo export");').not.toMatch(comment("scripts/x.mjs"));
    expect("   * runs expo export */").toMatch(comment("scripts/x.mjs"));
    expect("   * runs expo export").toMatch(comment("scripts/x.mjs"));
    expect("  *) npx expo export ;;").not.toMatch(comment("scripts/x.sh"));
    expect('/* lint */ execSync("npx expo export");').not.toMatch(comment("scripts/x.mjs"));
    expect("  /* runs expo export */").toMatch(comment("scripts/x.mjs"));
    const named = CI_TEXT_FILES.flatMap((file) =>
      read(file)
        .split("\n")
        .flatMap((line, index) => (!comment(file).test(line) && (EXPO_TOOLING.test(line) || MOBILE_WORKSPACE.test(line)) ? [`${file}:${index + 1}: ${line.trim()}`] : [])),
    );
    expect(named).toEqual([]);
  });

  it("no CI command or script hands turbo a task that apps/mobile has, directly or through an npm script", () => {
    expect(COMMANDS.filter((c) => mobileTask(c.run) !== undefined).map((c) => `${c.file}: ${c.step}`)).toEqual([]);
    expect(COMMANDS.flatMap((c) => (mobileScript(c.run, c.directory) ? [`${c.file}: ${c.step}: npm run ${mobileScript(c.run, c.directory)}`] : []))).toEqual([]);
    expect(CI_TEXT_FILES.filter((file) => mobileTask(shellOf(file)) !== undefined)).toEqual([]);
    // A script can run from any folder, and an image is built from the root: both are read as run from the root.
    expect(CI_TEXT_FILES.filter((file) => !CI_FILES.includes(file) && mobileScript(shellOf(file), ".") !== undefined)).toEqual([]);
  });

  // `npm ci` would run an install hook of the root (it has none today), and CI runs the other workspaces' scripts.
  it("no npm script outside apps/mobile reaches it, but the root's dev, lint and dev:mobile", () => {
    const reaching = MANIFESTS.filter((file) => file !== "apps/mobile/package.json").flatMap((file) =>
      Object.entries(scriptsOf(file))
        .filter(([name, body]) =>
          file === "package.json"
            ? MOBILE_SCRIPTS.includes(name)
            : mobileTask(body) !== undefined || EXPO_TOOLING.test(body) || MOBILE_WORKSPACE.test(body) || mobileScript(body, path.posix.dirname(file)) !== undefined,
        )
        .map(([name]) => `${file}: ${name}`),
    );
    expect(reaching).toEqual(["package.json: dev", "package.json: lint", "package.json: dev:mobile"]);
  });

  // The root's `npm run build` is `turbo build`: it would build apps/mobile if it had a build script.
  it("apps/mobile has no build script and is in .dockerignore, which both image builds share", () => {
    expect(MOBILE_TASKS).not.toContain("build");
    expect(read(".dockerignore").split("\n")).toContain("apps/mobile");
  });
});

describe("emails: only packages/email reaches htmlparser2 8 and domutils 3", () => {
  // @react-email/render turns HTML into text with html-to-text, which parses it
  // with htmlparser2; htmlparser2 loads domutils, whose advisories keep the
  // chain open. npm hoists them all to the root node_modules, so any workspace
  // could import them without declaring them. A name of those packages
  // between quotes counts as an import, whatever stands before it: `from`,
  // `require(`, or a variable that an `import()` or a `createRequire` takes
  // later. The quotes may be escaped, as a package.json or an exec form
  // writes them.
  const HTML_PARSERS = ["htmlparser2", "domutils", "html-to-text", "@selderee/plugin-htmlparser2"];
  const importOf = (names: string) => new RegExp(`\\\\*["'\`](?:${names})(?:/[^"'\`]*)?\\\\*["'\`]`);
  const PARSER_IMPORT = importOf(HTML_PARSERS.join("|"));
  const IMPORT = importOf([...HTML_PARSERS, "@react-email/[\\w-]+"].join("|"));
  // This file quotes the imports it looks for, so it is not read.
  const SELF = "apps/web/__tests__/scripts/npm-audit-open-findings.test.ts";
  const isSource = (file: string) => /\.(?:[cm]?[jt]s|[jt]sx)$/.test(file);
  // The folders with the code that ships and the code CI runs: every file of theirs outside packages/email, but this one, whatever its type.
  const OUTSIDE_EMAIL = files("apps", "packages", "scripts", "load").filter((file) => !file.startsWith("packages/email/") && file !== SELF);
  const SOURCES = OUTSIDE_EMAIL.filter(isSource);
  const EMAIL_SOURCES = files("packages/email").filter((file) => isSource(file) && !file.startsWith("packages/email/__tests__/"));

  it("recognises those packages named between quotes", () => {
    for (const line of [
      'import { parseDocument } from "htmlparser2";',
      "import * as domutils from 'domutils'",
      'const { convert } = require("html-to-text");',
      'const parser = await import("htmlparser2/lib/Parser");',
      'import "domutils";',
      'import { toPlainText } from "@react-email/render";',
      'import { render } from "@react-email/components";',
      'const name = "domutils";',
      'const utils = createRequire(import.meta.url)("domutils");',
    ]) {
      expect(line, line).toMatch(IMPORT);
    }
    expect('import { toPlainText } from "@react-email/render";').not.toMatch(PARSER_IMPORT);
    for (const line of ['import { render } from "@scaliahr/email/render";', "// htmlparser2 parses the HTML of the email", 'const name = "domutils-like";']) {
      expect(line, line).not.toMatch(IMPORT);
    }
  });

  it("no file outside packages/email names them or @react-email between quotes", () => {
    expect(SOURCES.length).toBeGreaterThan(500);
    expect(SOURCES.some((file) => file.startsWith("apps/worker/src/"))).toBe(true);
    // Nor a shell script, an npm script, a workflow or an image build, in a `node -e` for instance.
    expect([...OUTSIDE_EMAIL, "package.json", ...CI_FILES, "docker-compose.yml"].filter((file) => IMPORT.test(read(file)))).toEqual([]);
    expect("node -e 'require(\"domutils\")'").toMatch(IMPORT);
    expect(String.raw`"x": "node -e \"require(\"domutils\")\""`).toMatch(IMPORT);
    expect(JSON.stringify({ x: String.raw`node -e "require(\"domutils\")"` })).toMatch(IMPORT);
  });

  // The HTML that reaches the parser is the one our own JSX renders: one call
  // turns it into text; no file of the package, its own tests apart, uses
  // dangerouslySetInnerHTML or toPlainText, names Markdown, Font or Tailwind
  // (the installed @react-email components that set inner HTML from what they
  // are given; Button sets numbers it computes) or imports the parser; and the package
  // gives nobody else @react-email's render: its only door is renderEmail,
  // which takes the data of a job and not an element.
  it("packages/email parses only the HTML it renders from its own JSX", () => {
    expect(EMAIL_SOURCES.length).toBeGreaterThan(10);
    expect(EMAIL_SOURCES.filter((file) => /@react-email\//.test(read(file)))).toContain("packages/email/src/render.tsx");
    expect(EMAIL_SOURCES.filter((file) => /plainText/.test(read(file)))).toEqual(["packages/email/src/render.tsx"]);
    expect(read("packages/email/src/render.tsx").match(/plainText/g)).toHaveLength(1);
    expect(read("packages/email/src/render.tsx")).toContain("render(element, { plainText: true })");
    expect(EMAIL_SOURCES.filter((file) => PARSER_IMPORT.test(read(file)) || /dangerouslySetInnerHTML|toPlainText|\b(?:Markdown|Font|Tailwind)\b/.test(read(file)))).toEqual([]);
    expect(EMAIL_SOURCES.filter((file) => /\bexport\b[^;]*?\bfrom\s*["']@react-email\//.test(read(file)))).toEqual([]);
    // Only render.tsx holds @react-email's render: in the other files, a name of @react-email between quotes
    // stands only in a static import of named bindings that are not render, toPlainText, pretty or Markdown.
    const NAMED_IMPORT = /\bimport\s*(?:type\s+)?\{([^}]*)\}\s*from\s*["']@react-email\/[^"']+["']/g;
    const holdsRender = (file: string) =>
      /["'`]@react-email\//.test(read(file).replace(NAMED_IMPORT, (whole, names: string) => (/\b(?:render|toPlainText|pretty|Markdown)\b/.test(names) ? whole : "")));
    expect(EMAIL_SOURCES.filter(holdsRender)).toEqual(["packages/email/src/render.tsx"]);
    expect(EMAIL_SOURCES.filter((file) => /@react-email\//.test(read(file))).length).toBeGreaterThan(1);
    expect(read("packages/email/src/render.tsx").match(/^export\b(?! interface | type ).*$/gm)).toEqual([
      "export async function renderEmail(job: RenderableEmail, tenant: TenantBranding | null, options: RenderOptions): Promise<RenderedEmail> {",
    ]);
    expect(read("packages/email/src/index.ts").split("\n").filter((line) => /render\.js/.test(line))).toEqual([
      'export { renderEmail, type RenderedEmail, type RenderOptions } from "./render.js";',
    ]);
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
  // advisories in reach of other code. The advisories are domutils' (up to
  // 4.0.2), and htmlparser2 8 asks for domutils ^3: this test stays until the
  // chain installs a domutils and an htmlparser2 that npm audit clears.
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
  // As root, like the D44 search: the image's own user cannot read every folder.
  const FIND =
    'find / -xdev -type d \\( -path "*/node_modules/prisma" -o -path "*/node_modules/@prisma/config" -o -path "*/node_modules/effect" -o -path "*/node_modules/deepmerge-ts" \\)';
  // The whole script: a line before the search (`set +e`, `exit 0`) or after it
  // (`|| true`) could hide a docker run or a find that failed.
  const RUN = [
    "for image in scaliahr-web:local scaliahr-worker:local; do",
    `  found="$(docker run --rm --user 0 --entrypoint sh "$image" -c '${FIND}')"`,
    '  if [ -n "$found" ]; then',
    '    echo "::error::$image carries packages of the Prisma CLI, which no production image may have:"',
    '    echo "$found"',
    "    exit 1",
    "  fi",
    '  echo "$image carries no prisma, @prisma/config, effect or deepmerge-ts package."',
    "done",
    "",
  ].join("\n");
  interface Conditional extends RunDefaults {
    if?: unknown;
    "continue-on-error"?: unknown;
    steps: Step[];
  }
  const ci = parse(read(".github/workflows/ci.yml")) as RunDefaults & { jobs: Record<string, Conditional> };
  const job = ci.jobs.images;
  const steps = job.steps;
  const step = steps.find((s) => s.name === STEP);

  it("CI searches both built images before they leave the job, and nothing in the job skips the search", () => {
    expect(step?.run).toBe(RUN);
    // With the default shell (bash -e), a docker run or a find that fails stops the step, and a failed step stops the job.
    expect([step?.if, step?.shell, step?.["continue-on-error"]]).toEqual([undefined, undefined, undefined]);
    expect([job.if, job["continue-on-error"]]).toEqual([undefined, undefined]);
    expect([ci.defaults?.run?.shell, job.defaults?.run?.shell]).toEqual([undefined, undefined]);
    const names = steps.map((s) => s.name);
    expect(names.indexOf("Build the web and worker images (npm run local:up -- --build-only)")).toBeGreaterThanOrEqual(0);
    expect(names.indexOf(STEP)).toBeGreaterThan(names.indexOf("Build the web and worker images (npm run local:up -- --build-only)"));
    expect(names.indexOf(STEP)).toBeLessThan(names.indexOf("The images, for the e2e shards and the docker job (D72)"));
    // No step of the job runs after one that failed: the images are not saved when the search finds the CLI.
    expect(steps.filter((s) => s.if !== undefined || s["continue-on-error"] !== undefined).map((s) => s.name)).toEqual([]);
  });

  // The step's own find, run here on a folder instead of the image's root.
  it("its search finds the CLI's four packages and not the Prisma client", () => {
    const planted = ["app/node_modules/prisma", "app/node_modules/@prisma/config", "app/apps/web/node_modules/effect", "node_modules/deepmerge-ts"];
    const allowed = ["app/node_modules/@prisma/client", "app/node_modules/.prisma/client", "app/node_modules/prisma-extension", "app/prisma"];
    const tmp = mkdtempSync(path.join(tmpdir(), "prisma-cli-"));
    try {
      for (const dir of [...planted, ...allowed]) mkdirSync(path.join(tmp, dir), { recursive: true });
      const found = spawnSync("sh", ["-c", FIND.replace("find / ", 'find "$0" '), tmp], { encoding: "utf-8" });
      expect(found.status, found.stderr).toBe(0);
      expect(found.stdout.trim().split("\n").sort()).toEqual(planted.map((dir) => path.join(tmp, dir)).sort());
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  // npm audit lists effect up to 3.22.0, and @prisma/config 6.19.3 asks for 3.21.0: the override holds it above.
  it("the override of the root package.json keeps the lockfile's only effect at 3.22.6", () => {
    expect((JSON.parse(read("package.json")) as { overrides?: unknown }).overrides).toEqual({ "@prisma/config@6.19.3": { effect: "3.22.6" } });
    expect(copies("effect").map((copy) => copy.version)).toEqual(["3.22.6"]);
    expect(LOCK["node_modules/@prisma/config"]).toMatchObject({ version: "6.19.3", dependencies: { effect: "3.21.0" } });
  });

  // The worker image installs with `npm ci --omit=dev`, which the lockfile
  // describes. The web image ships the files Next traces into its standalone
  // output, which the lockfile does not describe: there the search of the step
  // above is the proof.
  it("the worker's production dependencies do not include the CLI", () => {
    const closure = productionClosure("apps/worker");
    expect(closure.size).toBeGreaterThan(50);
    expect(closure.has("node_modules/pg-boss")).toBe(true);
    for (const name of PRISMA_CLI) {
      expect(copies(name).length, name).toBeGreaterThan(0);
      expect(copies(name).filter(({ entry }) => closure.has(entry)), name).toEqual([]);
    }
    // The same walk does reach the CLI from the web, through @prisma/client's peer.
    expect(productionClosure("apps/web").has("node_modules/prisma")).toBe(true);
  });
});

describe("postcss inside next: it reads only the repository's CSS, through Next", () => {
  // next 15 pins postcss 8.4.31 and runs it in `next build`. Its advisories
  // need CSS, or a source map next to it, that an attacker wrote: here it
  // reads the CSS of the repository and of tailwindcss. That stops holding
  // if code of ours hands PostCSS a text at run time, such as the CSS of a
  // tenant's theme, which today is written as a string and never parsed
  // (apps/web/src/lib/theme/css.ts).
  const POSTCSS_IMPORT = /["'`]postcss(?:\/[^"'`]*)?["'`]/;
  const isSource = (file: string) => /\.(?:[cm]?[jt]s|[jt]sx)$/.test(file);
  // A test may parse CSS with it: tests run in CI on the repository's own files and are in no image.
  const isTest = (file: string) => /(?:^|\/)(?:__tests__|e2e)\//.test(file) || /\.(?:test|spec)\.[cm]?[jt]sx?$/.test(file);
  const SOURCES = files("apps", "packages", "scripts", "load").filter((file) => isSource(file) && !isTest(file));
  // First version without an advisory: they reach 8.5.22.
  const FIXED = [8, 5, 23];
  const isAffected = (version: string | undefined) => {
    const parts = /^(\d+)\.(\d+)\.(\d+)$/.exec(version ?? "")?.slice(1).map(Number);
    // A version this cannot read counts as affected.
    if (!parts) return true;
    for (let i = 0; i < 3; i++) if (parts[i] !== FIXED[i]) return parts[i] < FIXED[i];
    return false;
  };

  it("recognises an import of postcss and an affected version", () => {
    for (const line of ['import postcss from "postcss";', "const postcss = require('postcss')", 'await import("postcss/lib/parser")', "load(`postcss`)"]) {
      expect(line, line).toMatch(POSTCSS_IMPORT);
    }
    for (const line of ['plugins: { "@tailwindcss/postcss": {} }', 'import "postcss-nested";', "// postcss runs in next build"]) {
      expect(line, line).not.toMatch(POSTCSS_IMPORT);
    }
    expect(["8.4.31", "8.4.49", "8.5.22", "7.0.39", undefined, "8.5.x"].map(isAffected)).toEqual([true, true, true, true, true, true]);
    expect(["8.5.23", "8.5.35", "8.6.0", "9.0.0"].map(isAffected)).toEqual([false, false, false, false]);
    expect(SOURCES).toEqual(expect.arrayContaining(["apps/web/postcss.config.mjs", "apps/web/src/lib/theme/css.ts", "apps/web/next.config.ts"]));
    expect(SOURCES).not.toContain("apps/web/__tests__/static/font-size-density.test.ts");
  });

  it("no code that ships or that CI runs outside the tests imports postcss", () => {
    expect(SOURCES.filter((file) => POSTCSS_IMPORT.test(read(file)))).toEqual([]);
  });

  it("Next loads one plugin into it, tailwind's", async () => {
    const config = (await import(path.join(REPO, "apps/web/postcss.config.mjs"))) as { default: { plugins: Record<string, unknown> } };
    expect(config.default).toEqual({ plugins: { "@tailwindcss/postcss": {} } });
    // A "postcss" key in a package.json wins over the config file (next/dist/lib/find-config.js), so there is none.
    expect(MANIFESTS.filter((file) => "postcss" in (JSON.parse(read(file)) as Record<string, unknown>))).toEqual([]);
    // The only PostCSS config of the repository: another one would load other plugins.
    expect(files("apps", "packages").filter((file) => /(?:^|\/)\.?postcss(?:rc|\.config)[^/]*$/.test(file))).toEqual(["apps/web/postcss.config.mjs"]);
  });

  it("the copies with an advisory are the ones next and @expo/metro-config pin", () => {
    expect(
      copies("postcss")
        .filter(({ version }) => isAffected(version))
        .map(({ entry, dependents }) => ({ entry, dependents })),
    ).toEqual([
      { entry: "apps/web/node_modules/next/node_modules/postcss", dependents: ["apps/web/node_modules/next"] },
      { entry: "node_modules/@expo/metro-config/node_modules/postcss", dependents: ["node_modules/@expo/metro-config"] },
    ]);
    // The copy the web declares, which @tailwindcss/postcss runs on, has no advisory.
    expect(isAffected(LOCK["node_modules/postcss"]?.version)).toBe(false);
  });
});

describe("Vitest 3: CI runs it without a listening server", () => {
  // --ui and --api start an HTTP server; browser mode starts one and a browser.
  const SERVER_FLAG = /(?:^|[\s"'`])--(?:ui|api|browser)(?![\w-])/;
  const CONFIGS = files("apps", "packages", "scripts", "load").filter((file) => /(?:^|\/)(?:vitest(?:\.[\w-]+)?\.(?:config|workspace)|vite\.config)\.[cm]?[jt]s$/.test(file));
  // `vitest`, `npx "vitest@3.2.7"`, `./node_modules/.bin/vitest` and `node node_modules/vitest/vitest.mjs`.
  const VITEST = /(?:^|[\s/"'`])vitest(?:@[^\s"'`]+|\.[cm]?js)?["'`]?(?=\s|$)/;
  // The npm scripts that run vitest, directly or through another of them:
  // `npm test -- --ui` and `turbo run test -- --ui` give the flag to vitest.
  // A script or a task that a GitHub expression names could be one of them.
  const VITEST_SCRIPTS = new Set<string>();
  const runsVitest = (command: string) =>
    !/^(?:echo|printf)\s/.test(command) &&
    (VITEST.test(command) ||
      npmRuns(command).some((run) => VITEST_SCRIPTS.has(run.name) || run.name.includes("${{")) ||
      (turboWords(command) ?? []).some((word) => VITEST_SCRIPTS.has(word) || (!word.startsWith("-") && word.includes("${{"))));
  const ALL_SCRIPTS = MANIFESTS.flatMap((file) => Object.entries(scriptsOf(file)));
  for (let grew = true; grew; ) {
    grew = false;
    for (const [name, body] of ALL_SCRIPTS) {
      if (VITEST_SCRIPTS.has(name) || !commandsOf(body).some(runsVitest)) continue;
      VITEST_SCRIPTS.add(name);
      grew = true;
    }
  }
  /** The commands of a shell text that run vitest, each on one line. */
  const vitestCommands = (text: string) => commandsOf(text).filter(runsVitest);

  it("recognises a command that runs vitest and a server flag on it", () => {
    expect([...VITEST_SCRIPTS].sort()).toEqual(["test", "test:integration", "test:watch"]);
    for (const run of [
      "npx vitest --ui",
      "npx vitest run --api.port=51204",
      "vitest --browser=chromium",
      "npx vitest run \\\n  --config vitest.integration.config.ts \\\n  --ui",
      "npm test -- --ui",
      "npm test -w @scaliahr/web -- --ui",
      "npm run test:integration -w @scaliahr/worker -- --api",
      "npm -w @scaliahr/worker run test:integration -- --browser",
      "./node_modules/.bin/vitest run --api",
      'npx --yes "vitest@3.2.7" run --ui',
      "npx vitest@3 --api",
      'npm test -w @scaliahr/web -- "--ui"',
      "npm --prefix apps/web test -- --ui",
      "turbo run test -- --ui",
      "npx turbo test -- --api",
      'npx vitest run --maxWorkers="$(nproc)" --ui',
      'npx vitest run --config "$(pwd)/vitest.config.ts" --api',
      'npx vitest run -t "parses (empty)" --ui',
      'npx vitest run -t "issue #12" --ui',
      'npx vitest run -t "a & b" --ui',
      "npx vitest run 2>&1 --ui",
      "npx vitest run > out.txt --ui",
      "npm test 2>&1 -- --ui",
      'npx vitest run > "$(mktemp)" --ui',
      "npx vitest run --maxWorkers=${{ matrix.w || 2 }} --ui",
      "npx vitest run > $(mktemp) --ui",
      "node node_modules/vitest/vitest.mjs --ui",
      "psql x <<'SQL'\n  -- don't\nSQL\nnpm test -- --ui\necho ok",
    ]) {
      expect(vitestCommands(run).filter((command) => SERVER_FLAG.test(command)), run).toHaveLength(1);
    }
    for (const run of ["npx vitest run", "npx vitest run --config vitest.integration.config.ts", "npm -w @scaliahr/worker run test:integration", "npm test"]) {
      expect(vitestCommands(run), run).toHaveLength(1);
      expect(vitestCommands(run).filter((command) => SERVER_FLAG.test(command)), run).toEqual([]);
    }
    for (const js of [
      'execFileSync("npx", ["vitest", "run", "--ui"], { stdio: "inherit" });',
      'spawnSync("npx", [\n  "vitest",\n  "run", // once\n  "--ui",\n]);',
      'execSync("npm test -- --api", { cwd });',
    ]) {
      expect(vitestCommands(joinArguments(js)).filter((command) => SERVER_FLAG.test(command)), js).toHaveLength(1);
    }
    // Another tool's flag, and a word that only contains "vitest".
    expect(vitestCommands('npx playwright test --ui\necho "vitest finished"\nnpm run check:forbidden')).toEqual([]);
  });

  it("every CI command that runs vitest is `npx vitest run` or one of the npm scripts, without a server flag", () => {
    const commands = COMMANDS.flatMap((c) => vitestCommands(c.run));
    expect(commands.length).toBeGreaterThanOrEqual(5);
    expect(commands.filter((command) => SERVER_FLAG.test(command))).toEqual([]);
    // A word with a GitHub expression before any `=` (`${{ matrix.flags }}`, `--${{ matrix.flag }}`) could be one of
    // those flags; the value of an option written with `=` (`--shard=${{ matrix.shard }}/4`) is not.
    const EXPRESSION_WORD = /(?:^|\s)[^\s=]*\$\{\{/;
    expect("npx vitest run --${{}}").toMatch(EXPRESSION_WORD);
    expect("npx vitest run --shard=${{}}/4").not.toMatch(EXPRESSION_WORD);
    expect(commands.filter((command) => EXPRESSION_WORD.test(command))).toEqual([]);
    expect(vitestCommands("npx vitest run ${{ matrix.flags }}\nnpm run ${{ matrix.script }} -- --ui\nnpm run e2e -- --shard=${{ matrix.shard }}/${{ strategy.job-total }}")).toEqual([
      "npx vitest run ${{}}",
      "npm run ${{}} -- --ui",
    ]);
    expect(commands.filter((command) => VITEST.test(command) && !/^npx vitest run(?:\s|$)/.test(command))).toEqual([]);
  });

  it("no script of a workspace or of scripts/ gives vitest a server flag", () => {
    const scripts = MANIFESTS.flatMap((file) => Object.entries(scriptsOf(file)).map(([name, body]) => ({ at: `${file}: ${name}`, text: body })));
    const shell = SCRIPT_FILES.map((file) => ({ at: file, text: shellOf(file) }));
    const vitest = [...scripts, ...shell].flatMap(({ at, text }) => vitestCommands(text).map((command) => ({ at, command })));
    expect(vitest.length).toBeGreaterThanOrEqual(7);
    expect(vitest.map(({ at }) => at)).toContain("scripts/run-integration-tests.sh");
    expect(vitest.filter(({ command }) => SERVER_FLAG.test(command)).map(({ at }) => at)).toEqual([]);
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
    // `ui: true`, `"api": { port }` and the shorthand `{ browser }`.
    const SERVER_KEY = /(?<![\w/@.-])["']?(?:ui|api|browser)["']?\s*[:,}]/;
    for (const text of ["test: { ui: true }", 'test: { "api": { port: 51204 } }', "test: { browser }", "test: { globals: true, ui }"]) {
      expect(text, text).toMatch(SERVER_KEY);
    }
    // An alias to a folder named api is not the option.
    expect('alias: { "@/lib/api": "./src/lib/api" }').not.toMatch(SERVER_KEY);
    expect(CONFIGS.filter((file) => SERVER_KEY.test(read(file)))).toEqual([]);
    // A vitest command that names its config (`--config x`, or `-c x` with x a JavaScript or TypeScript file)
    // names one of those files, by its name or by the end of its path.
    const texts = [...COMMANDS.map((c) => c.run), ...MANIFESTS.flatMap((file) => Object.values(scriptsOf(file))), ...SCRIPT_FILES.map(shellOf)];
    const CONFIG_OPTION = /(?:^|[\s"'`])(?:--config["'`]?[=\s]+["'`]?([^\s"'`]+)|-c["'`]?[=\s]+["'`]?([^\s"'`]+\.[cm]?[jt]s)(?=["'`\s]|$))/g;
    const configsOf = (text: string) => vitestCommands(text).flatMap((command) => [...command.matchAll(CONFIG_OPTION)].map(([, long, short]) => (long ?? short).replace(/^\.\//, "")));
    const known = (config: string) => CONFIGS.some((file) => file === config || file.endsWith(`/${config}`));
    expect(configsOf("npm test -- --config vitest.config.browser.ts\nturbo run test -- -c ./vitest.ci.ts\nbash -c 'npm test'")).toEqual(["vitest.config.browser.ts", "vitest.ci.ts"]);
    expect(configsOf('npx vitest run "--config=vitest.ci.ts"\nnpx vitest run "--config" "vitest.b.ts"\nnpx vitest run "-c" vitest.c.ts')).toEqual(["vitest.ci.ts", "vitest.b.ts", "vitest.c.ts"]);
    expect(["vitest.config.ts", "web/vitest.integration.config.ts", "scripts/vitest.config.ts", "../../vitest.config.ts", "vitest.ci.ts"].filter(known)).toEqual(["vitest.config.ts", "web/vitest.integration.config.ts"]);
    expect(texts.flatMap(configsOf)).toContain("vitest.integration.config.ts");
    expect(texts.flatMap(configsOf).filter((config) => !known(config))).toEqual([]);
  });

  it("the packages those modes need are not installed", () => {
    const installed = Object.keys(LOCK).filter((key) => /node_modules\/@vitest\/(?:ui|browser)(?:-|$)/.test(key));
    expect(installed).toEqual([]);
  });
});
