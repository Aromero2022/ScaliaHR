import { afterAll, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

/**
 * D72: the two modes of scripts/local-up.sh that let CI build the images once.
 * --build-only builds this checkout's images and starts nothing (the images
 * job); --prebuilt starts the images loaded from that job without building,
 * only if they are this checkout's and the web was built with this Supabase's
 * anon key (the docker job and the e2e shards). Run here on a copy of the
 * script, with docker, supabase, git, node and curl that record their calls.
 */

const REPO = path.resolve(__dirname, "../../../..");
const dirs: string[] = [];
afterAll(() => dirs.forEach((dir) => rmSync(dir, { recursive: true, force: true })));

const REVISION = "bc68baf10c30";
const ANON_KEY = "clave-anon-de-supabase-local";

type Fake = { imageRevision?: string; missingImage?: string; bakedKey?: string; dbUrl?: string; noRevision?: boolean; runStatus?: number; anonKey?: string };

function localUp(mode: string | string[], fake: Fake = {}) {
  const root = mkdtempSync(path.join(tmpdir(), "d72-local-up-"));
  dirs.push(root);
  const repo = path.join(root, "repo");
  const bin = path.join(root, "bin");
  const calls = path.join(root, "calls.log");
  for (const dir of [path.join(repo, "scripts/lib"), path.join(repo, "node_modules/pg"), bin]) mkdirSync(dir, { recursive: true });
  for (const file of ["scripts/local-up.sh", "scripts/lib/local-db-guard.sh", ".env.docker.example"]) copyFileSync(path.join(REPO, file), path.join(repo, file));

  const stub = (name: string, body: string) => {
    writeFileSync(path.join(bin, name), `#!/usr/bin/env bash\necho "${name} $*" >> "${calls}"\n${body}\n`);
    chmodSync(path.join(bin, name), 0o755);
  };
  stub("git", fake.noRevision ? "exit 128" : `echo "${REVISION}"`);
  stub("node", "exit 0");
  stub(
    "supabase",
    `if [ "$1" = status ]; then
  echo 'DB_URL="${fake.dbUrl ?? "postgresql://postgres:postgres@127.0.0.1:54322/postgres"}"'
  echo 'ANON_KEY="${fake.anonKey ?? ANON_KEY}"'
  echo 'SERVICE_ROLE_KEY="clave-de-servicio-local"'
  echo 'MAILPIT_URL="http://127.0.0.1:54324"'
  echo 'S3_PROTOCOL_REGION="local"'
  echo 'S3_PROTOCOL_ACCESS_KEY_ID="llave-s3-local"'
  echo 'S3_PROTOCOL_ACCESS_KEY_SECRET="secreto-s3-local"'
  echo 'STORAGE_S3_URL="http://127.0.0.1:54321/storage/v1/s3"'
fi
exit 0`,
  );
  stub("curl", `case "$*" in *search*) echo '{"messages_count":1}' ;; *) echo '{"status":"ok"}' ;; esac`);
  stub(
    "docker",
    `case "$1 $2" in
  "compose version" | "info ") exit 0 ;;
  "compose --env-file")
    echo "  env SUPABASE_NETWORK=\${SUPABASE_NETWORK:-} MAILPIT_HOST=\${MAILPIT_HOST:-} GIT_REVISION=\${GIT_REVISION:-} STORAGE_S3_CONTAINER_URL=\${STORAGE_S3_CONTAINER_URL:-}" >> "${calls}"
    [ "$4" = port ] && echo 0.0.0.0:3000
    exit 0 ;;
  "image inspect")
    if [ "$3" = -f ]; then echo "${fake.imageRevision ?? REVISION}"; exit 0; fi
    [ "$3" != "${fake.missingImage ?? "none"}" ] ;;
  "ps --filter")
    case "$3" in publish=54322) echo supabase_db_repo ;; publish=54324) echo supabase_inbucket_repo ;; esac ;;
  "inspect -f") echo supabase_network_repo ;;
  "run --rm") ${fake.runStatus === undefined ? `[ "\${@: -1}" = "${fake.bakedKey ?? ANON_KEY}" ]` : `exit ${fake.runStatus}`} ;;
  *) echo "unexpected docker $*" >&2; exit 9 ;;
esac`,
  );

  const result = spawnSync("bash", [path.join(repo, "scripts/local-up.sh"), ...[mode].flat()], {
    cwd: repo,
    encoding: "utf-8",
    env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, SUPABASE_NETWORK: "", MAILPIT_HOST: "", GIT_REVISION: "" },
  });
  const log = existsSync(calls) ? readFileSync(calls, "utf-8") : "";
  return { ...result, log, envFile: path.join(repo, ".env.docker") };
}

describe("local-up.sh --build-only (D72, the images job)", () => {
  const run = localUp("--build-only");

  it("builds both images of this checkout, labelled with its revision, and starts nothing", () => {
    expect(run.status, run.stderr).toBe(0);
    expect(run.log).toContain("docker compose --env-file .env.docker build\n");
    expect(run.log).toContain(`env SUPABASE_NETWORK=unused MAILPIT_HOST=unused GIT_REVISION=${REVISION} STORAGE_S3_CONTAINER_URL=\n`);
    expect(run.log).not.toMatch(/^docker compose .*\bup\b/m);
    expect(run.stdout).toContain(`scaliahr-web:local is revision ${REVISION}`);
    expect(run.stdout).toContain(`scaliahr-worker:local is revision ${REVISION}`);
  });

  it("never starts Supabase, migrates, sets passwords nor runs a smoke check", () => {
    expect(run.log).not.toMatch(/^supabase /m);
    expect(run.log).not.toMatch(/^node /m);
    expect(run.log).not.toMatch(/^curl /m);
  });

  it("refuses a checkout git cannot name, whose label --prebuilt could not match", () => {
    const unnamed = localUp("--build-only", { noRevision: true });
    expect(unnamed.status).toBe(1);
    expect(unnamed.stderr).toContain("::error::git cannot name this checkout's revision: --build-only labels the images with it.");
    expect(unnamed.log).not.toMatch(/^docker compose .*\bbuild\b/m);
  });

  it("builds with the anon key of .env.docker.example, which --prebuilt checks against Supabase", () => {
    const example = readFileSync(path.join(REPO, ".env.docker.example"), "utf-8");
    expect(readFileSync(run.envFile, "utf-8")).toContain(example.split("\n").find((line) => line.startsWith("NEXT_PUBLIC_SUPABASE_ANON_KEY=")));
  });
});

describe("local-up.sh --prebuilt (D72, the docker job and the e2e shards)", () => {
  it("starts the loaded images without building, on this Supabase, and runs every smoke check", () => {
    const run = localUp("--prebuilt");
    expect(run.status, run.stderr).toBe(0);
    expect(run.log).toContain("docker compose --env-file .env.docker up --no-build --detach --wait --wait-timeout 300\n");
    expect(run.log).toContain("env SUPABASE_NETWORK=supabase_network_repo MAILPIT_HOST=supabase_inbucket_repo");
    // D75 (PR 7a): Storage checks an S3 signature against Kong's published port, so the containers use it.
    expect(run.log).toContain(" STORAGE_S3_CONTAINER_URL=http://host.docker.internal:54321/storage/v1/s3\n");
    expect(run.log).not.toMatch(/\bbuild\b(?<!--no-build)/m);
    expect(run.log).toMatch(/^node .*set-local-role-passwords\.mjs/m);
    expect(run.log).toMatch(/^supabase migration up --local/m);
    expect(run.log).toContain("exec -T worker node dist/smoke.js email");
    expect(run.stdout).toContain("[smoke] email delivered to Mailpit");
    // The anon key is read from Supabase local and looked for in the built web.
    expect(run.log).toContain(`docker run --rm --entrypoint sh scaliahr-web:local -c grep -rqF -- "$1" /app/apps/web/.next sh ${ANON_KEY}\n`);
  });

  it.each([
    ["a missing web image", { missingImage: "scaliahr-web:local" }, "There is no scaliahr-web:local image: load the images of npm run local:up -- --build-only first."],
    ["a missing worker image", { missingImage: "scaliahr-worker:local" }, "There is no scaliahr-worker:local image"],
    ["images of another revision", { imageRevision: "0123456789ab" }, `scaliahr-web:local is revision 0123456789ab, not this checkout's ${REVISION}.`],
    ["a web built with another anon key", { bakedKey: "otra-clave" }, "scaliahr-web:local was built with another anon key than this Supabase's (supabase status)."],
    ["a failed look for the anon key", { runStatus: 125 }, "Could not look for the anon key in scaliahr-web:local: docker run exited 125."],
    ["a checkout git cannot name", { noRevision: true }, "git cannot name this checkout's revision: --prebuilt starts only images of a named one."],
    // An empty key is in every file, so the look would pass whatever key the web was built with.
    ["a Supabase whose status gives no anon key", { anonKey: "" }, "supabase status gave no ANON_KEY: --prebuilt cannot check the web's anon key."],
  ])("refuses %s, before starting anything", (_case, fake, message) => {
    const run = localUp("--prebuilt", fake);
    expect(run.status).toBe(1);
    expect(run.stderr).toContain(`::error::${message}`);
    expect(run.log).not.toMatch(/^docker compose .*\b(up|build)\b/m);
  });

  it("still refuses a database that is not on this machine, before any password or container", () => {
    const run = localUp("--prebuilt", { dbUrl: "postgresql://postgres:pw@db.abcdefghij.supabase.co:5432/postgres" });
    expect(run.status).toBe(1);
    expect(run.stderr).toContain("not the local Supabase stack");
    expect(run.log).not.toMatch(/^node /m);
    expect(run.log).not.toMatch(/^docker (compose --env-file|run) /m);
  });
});

describe("local-up.sh options", () => {
  it("refuses an unknown option, naming the three it takes", () => {
    const run = localUp("--prebuild");
    expect(run.status).toBe(2);
    expect(run.stderr).toContain("::error::Unknown option --prebuild (only --rollback, --build-only or --prebuilt)");
    expect(run.log).toBe("");
  });

  it("refuses a second option or argument, before anything", () => {
    for (const args of [["--prebuilt", "--build-only"], ["--build-only", "extra"]]) {
      const run = localUp(args);
      expect(run.status).toBe(2);
      expect(run.stderr).toContain(`::error::One option at most, not ${args.join(" ")}`);
      expect(run.log).toBe("");
    }
  });
});
