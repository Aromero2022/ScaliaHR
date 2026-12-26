import { afterAll, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

/**
 * D78: the Codespace whose desktop has a browser, and `npm run codespace:abrir`,
 * which opens the app in it. The script runs here with a curl, a docker, a git,
 * an npm and a chromium that record their calls. CI does not build the dev
 * container, so the rest checks what its files promise: pinned versions, one
 * private port, no password, and a stack that starts only when asked.
 */

const REPO = path.resolve(__dirname, "../../../..");
const read = (file: string) => readFileSync(path.join(REPO, file), "utf-8");
const dirs: string[] = [];
afterAll(() => dirs.forEach((dir) => rmSync(dir, { recursive: true, force: true })));

const HEALTH_BODY = '{"status":"ok","checks":{"app":"ok","database":"ok"}}';

const REVISION = "bc68baf10c30";

type Fake = { health?: string; curlStatus?: number; running?: string; checkout?: string; chromium?: string | null; display?: string };

function abrir({ health = "200", curlStatus = 0, running = REVISION, checkout = REVISION, chromium = "exec sleep 5", display = ":1" }: Fake = {}) {
  const root = mkdtempSync(path.join(tmpdir(), "d78-codespace-"));
  dirs.push(root);
  const bin = path.join(root, "bin");
  const calls = path.join(root, "calls.log");
  mkdirSync(bin);
  // Only these programs are on the PATH, so a Chromium of this machine never counts.
  for (const tool of ["bash", "sleep", "setsid", "dirname"]) {
    symlinkSync(spawnSync("bash", ["-c", `command -v ${tool}`], { encoding: "utf-8" }).stdout.trim(), path.join(bin, tool));
  }
  const stub = (name: string, body: string) => {
    writeFileSync(path.join(bin, name), `#!${path.join(bin, "bash")}\necho "${name} $* LANGUAGE=\${LANGUAGE:-}" >> "${calls}"\n${body}\n`);
    chmodSync(path.join(bin, name), 0o755);
  };
  // As curl does: the body is printed unless -o takes it, and the code only with -w.
  stub(
    "curl",
    `case "$*" in *"-o /dev/null"*) ;; *) printf '%s' '${HEALTH_BODY}' ;; esac
case "$*" in *"-w %{http_code}"*) printf '%s' '${health}' ;; esac
exit ${curlStatus}`,
  );
  // No container: docker inspect ends with an error and prints nothing.
  stub("docker", running ? `echo "${running}"` : "exit 1");
  stub("git", checkout ? `echo "${checkout}"` : "exit 128");
  stub("npm", "");
  // Whether it leads its session: then closing the terminal does not close it.
  if (chromium !== null) stub("chromium", `read -r _ _ _ _ _ sid _ < /proc/$$/stat\necho "leader=$((sid == $$))" >> "${calls}"\n${chromium}`);

  const run = spawnSync(path.join(bin, "bash"), [path.join(REPO, "scripts/codespace-abrir.sh")], {
    encoding: "utf-8",
    timeout: 15_000,
    env: { ...process.env, LANGUAGE: "", PATH: bin, TMPDIR: root, DISPLAY: display },
  });
  const log = existsSync(calls) ? readFileSync(calls, "utf-8") : "";
  return { status: run.status, stdout: run.stdout, stderr: run.stderr, log, opened: /^chromium /m.test(log) };
}

// The script sleeps 3 seconds: on a busy runner a test may need more than Vitest's 5.
describe("npm run codespace:abrir (D78)", { timeout: 20_000 }, () => {
  it("is the script of package.json", () => {
    const { scripts } = JSON.parse(read("package.json")) as { scripts: Record<string, string> };
    expect(scripts["codespace:abrir"]).toBe("bash scripts/codespace-abrir.sh");
  });

  it("checks /api/health and opens the app on localhost, never on a forwarded address", () => {
    const run = abrir();
    expect(run.status, run.stderr).toBe(0);
    expect(run.log).toMatch(/^curl .*--max-time \d+ http:\/\/localhost:3000\/api\/health LANGUAGE=$/m);
    // The label local-up.sh gives the image, and the revision it takes it from.
    expect(run.log).toMatch(/^docker inspect -f \{\{index \.Config\.Labels "org\.opencontainers\.image\.revision"\}\} scaliahr-web-1 /m);
    expect(run.log).toMatch(/^git describe --always --dirty --abbrev=12 /m);
    // In Spanish, or Chromium offers to translate the app; "basic", or it may ask for a keyring.
    expect(run.log).toMatch(/^chromium --password-store=basic --start-maximized http:\/\/localhost:3000 LANGUAGE=es$/m);
    expect(run.log).toMatch(/^leader=1$/m);
    // It says to run local:up; it never runs it.
    expect(run.log).not.toMatch(/^npm /m);
    expect(run.stdout).toContain("Listo: mira la app en el escritorio");
    expect(run.stdout + run.stderr).not.toContain("status");
  });

  it("is done too when a window already open takes the page and the new process ends", () => {
    const run = abrir({ chromium: "exit 0" });
    expect(run.status, run.stderr).toBe(0);
    expect(run.stdout).toContain("Listo:");
  });

  it.each([
    ["nothing answers", { health: "000", curlStatus: 7 }, "(respuesta: 000)"],
    ["the app does not answer in time", { health: "000", curlStatus: 28 }, "(respuesta: 000)"],
    ["the database is down", { health: "503" }, "(respuesta: 503)"],
  ])("asks for npm run local:up and opens nothing when %s", (_case, fake, code) => {
    const run = abrir(fake);
    expect(run.status).toBe(1);
    expect(run.stderr).toContain(`La app no está lista en http://localhost:3000 ${code}.`);
    expect(run.stderr).toContain("Corre primero: npm run local:up");
    expect(run.opened).toBe(false);
    expect(run.stdout).toBe("");
  });

  // A local:up that fails after gh pr checkout leaves the app of the previous branch up.
  it.each([
    ["the app of another branch is running", { running: "0123456789ab" }],
    ["the running app has no revision", { running: "" }],
    ["neither docker nor git answers", { running: "", checkout: "" }],
  ])("opens nothing when %s", (_case, fake) => {
    const run = abrir(fake);
    expect(run.status).toBe(1);
    expect(run.stderr).toContain("La app que está corriendo no es la del código que tienes ahora.");
    expect(run.stderr).toContain("Corre: npm run local:up");
    expect(run.opened).toBe(false);
    expect(run.stdout).toBe("");
  });

  it.each([
    ["without a desktop", { display: "" }],
    ["without the browser", { chromium: null }],
  ])("says it only works in the Codespace %s", (_case, fake) => {
    const run = abrir(fake);
    expect(run.status).toBe(1);
    expect(run.stderr).toContain("solo funciona dentro del Codespace");
    expect(run.stderr).toContain("docs/RUNBOOK.md, sección 15");
    expect(run.log).toBe("");
  });

  it("does not say it is done when the browser ends with an error", () => {
    const run = abrir({ chromium: "exit 1" });
    expect(run.status).toBe(1);
    expect(run.stderr).toContain("El navegador del escritorio no abrió.");
    expect(run.stdout).toBe("");
  });
});

describe(".devcontainer (D78)", () => {
  type Config = {
    features: Record<string, Record<string, string | boolean>>;
    portsAttributes: Record<string, Record<string, string>>;
    [key: string]: unknown;
  };
  const text = read(".devcontainer/devcontainer.json");
  // JSON with comments, each on lines of its own.
  const config = JSON.parse(text.replace(/^\s*\/\/.*$/gm, "")) as Config;
  const dockerfile = read(".devcontainer/Dockerfile");
  const features = Object.keys(config.features);
  const option = (name: string) => config.features[features.find((feature) => feature.includes(`/${name}:`)) ?? ""];

  // A new key or instruction may widen what the container can do: it is decided here first.
  it("has these keys and instructions, and no other", () => {
    expect(Object.keys(config).sort()).toEqual([
      "build", "containerEnv", "features", "forwardPorts", "hostRequirements", "name",
      "otherPortsAttributes", "portsAttributes", "postCreateCommand", "remoteUser", "runArgs",
    ]);
    expect(config.build).toEqual({ dockerfile: "Dockerfile" });
    expect(dockerfile.match(/^[A-Z]+/gm)).toEqual(["FROM", "RUN", "ADD", "ADD"]);
    expect(Object.keys(option("desktop-lite") ?? {})).toEqual(["noVncVersion"]);
  });

  it("pins every feature and the base image, and the lock file has the same features by digest", () => {
    expect(features).toHaveLength(3);
    for (const feature of features) expect(feature).toMatch(/^ghcr\.io\/devcontainers\/features\/[a-z-]+:\d+\.\d+\.\d+$/);
    expect(dockerfile.match(/^FROM .*$/gm)).toEqual([
      expect.stringMatching(/^FROM mcr\.microsoft\.com\/devcontainers\/javascript-node:\S+@sha256:[0-9a-f]{64}$/),
    ]);

    const lock = JSON.parse(read(".devcontainer/devcontainer-lock.json")) as {
      features: Record<string, { version: string; resolved: string; integrity: string }>;
    };
    expect(Object.keys(lock.features).sort()).toEqual([...features].sort());
    for (const [feature, { version, resolved, integrity }] of Object.entries(lock.features)) {
      const [name, pinned] = feature.split(/:(?=\d)/);
      expect(version).toBe(pinned);
      expect(resolved).toBe(`${name}@${integrity}`);
      expect(integrity).toMatch(/^sha256:[0-9a-f]{64}$/);
    }
  });

  it("installs what the script and the runbook use, and Compose and buildx by checksum", () => {
    expect(dockerfile).toMatch(/^ {4}chromium chromium-l10n chromium-sandbox postgresql-client \\$/m);
    const adds = dockerfile.replace(/\\\n\s*/g, "").match(/^ADD .*$/gm) ?? [];
    expect(adds.map((add) => /\/([^/]+)$/.exec(add)?.[1])).toEqual(["docker-compose", "docker-buildx"]);
    for (const add of adds) {
      expect(add).toMatch(/^ADD --chmod=755 --checksum=sha256:[0-9a-f]{64} https:\/\/github\.com\/docker\/(compose|buildx)\/releases\/download\/v\d+\.\d+\.\d+\/\S+linux-(x86_64|amd64) \/usr\/local\/lib\/docker\/cli-plugins\//);
    }
    expect(adds[0]).toContain("/download/v2.");
  });

  it("names the version of each tool a feature would otherwise take as latest", () => {
    expect(option("docker-in-docker")).toMatchObject({ version: expect.stringMatching(/^\d+\.\d+\.\d+$/), moby: false, dockerDashComposeVersion: "none", installDockerBuildx: false });
    expect(option("github-cli")).toMatchObject({ version: expect.stringMatching(/^\d+\.\d+\.\d+$/) });
    expect(option("desktop-lite")).toMatchObject({ noVncVersion: expect.stringMatching(/^\d+\.\d+\.\d+$/) });
    expect(JSON.stringify(config) + dockerfile).not.toMatch(/latest/i);
  });

  it("runs the Node of .nvmrc, as the user node", () => {
    expect(dockerfile).toMatch(new RegExp(`^FROM \\S+:[\\d.]+-${read(".nvmrc").trim()}-\\w+@`, "m"));
    expect(config.remoteUser).toBe("node");
    expect(dockerfile).not.toMatch(/^USER /m);
  });

  it("forwards the desktop only, and says nothing about making a port public", () => {
    expect(config.forwardPorts).toEqual([6080]);
    expect(config.portsAttributes).toEqual({ "6080": { label: "Escritorio" } });
    expect(config.otherPortsAttributes).toEqual({ onAutoForward: "ignore" });
    expect(config).not.toHaveProperty("appPort");
    expect(JSON.stringify(config)).not.toMatch(/public|visibility/i);
  });

  it("holds no password or secret", () => {
    expect(JSON.stringify(config) + dockerfile).not.toMatch(/passw|secret|token|_KEY/i);
  });

  it("asks for 4 cores and 16 GB, installs the dependencies and starts nothing else", () => {
    expect(config.hostRequirements).toEqual({ cpus: 4, memory: "16gb" });
    expect(config.runArgs).toEqual(["--shm-size=1g"]);
    expect(Object.fromEntries(Object.entries(config).filter(([key]) => /Command$/.test(key)))).toEqual({ postCreateCommand: "npm ci" });
  });
});
