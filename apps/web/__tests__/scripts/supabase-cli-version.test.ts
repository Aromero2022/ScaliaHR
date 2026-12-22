import { describe, expect, it } from "vitest";
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";

/**
 * D26 and «Known Risk — Supabase CLI Version Pinned in CI»: CI and the local
 * scripts run one Supabase CLI, set in `SUPABASE_CLI_VERSION` at the top of
 * ci.yml. A bump that missed a script would run a different CLI locally, with
 * other images and another Auth. db-remote-sync.yml runs it against hosted
 * databases, so it pins the same version: `latest` once added a confirmation
 * prompt that stopped the sync.
 */

const REPO = path.resolve(__dirname, "../../../..");
const CI = readFileSync(path.join(REPO, ".github/workflows/ci.yml"), "utf-8");
// `SUPABASE_CLI_VERSION: 3.6.0` (YAML), `SUPABASE_CLI_VERSION="3.6.0"` (shell),
// `SUPABASE_CLI_VERSION = "3.6.0"` (JavaScript) and `supabase@3.6.0` (npx).
const PIN = /SUPABASE_CLI_VERSION\s*[:=]\s*"?(\d+\.\d+\.\d+)|supabase@(\d+\.\d+\.\d+)/g;

/** Every file under the given folders of the repository. */
function files(...dirs: string[]): string[] {
  return dirs.flatMap((dir) =>
    readdirSync(path.join(REPO, dir)).flatMap((name) => {
      const rel = path.join(dir, name);
      return statSync(path.join(REPO, rel)).isDirectory() ? files(rel) : [rel];
    }),
  );
}

const pins = files("scripts", ".github").flatMap((file) =>
  [...readFileSync(path.join(REPO, file), "utf-8").matchAll(PIN)].map((m) => ({ file, version: m[1] ?? m[2] })),
);

describe("Supabase CLI version (D26)", () => {
  it("is set once in ci.yml", () => {
    expect(CI.match(/^ {2}SUPABASE_CLI_VERSION: (\d+\.\d+\.\d+)$/gm)).toHaveLength(1);
  });

  it("is the same in every script and workflow that names one", () => {
    const ciVersion = /^ {2}SUPABASE_CLI_VERSION: (\d+\.\d+\.\d+)$/m.exec(CI)?.[1];
    expect(ciVersion).toBeDefined();
    // The two workflows, the four scripts with the constant and the two npx fallbacks.
    expect(new Set(pins.map((p) => p.file))).toEqual(
      new Set([
        ".github/workflows/ci.yml",
        ".github/workflows/db-remote-sync.yml",
        "scripts/d56-ab.sh",
        "scripts/demo-pasada.mjs",
        "scripts/e2e.sh",
        "scripts/lib/local-db-container.sh",
        "scripts/local-down.sh",
        "scripts/local-up.sh",
      ]),
    );
    expect(pins.filter((p) => p.version !== ciVersion)).toEqual([]);
  });

  it("is what db-remote-sync.yml installs", () => {
    const sync = readFileSync(path.join(REPO, ".github/workflows/db-remote-sync.yml"), "utf-8");
    expect(sync).toMatch(/^env:\n(?: {2}.*\n)*? {2}SUPABASE_CLI_VERSION: 3\.6\.0$/m);
    expect(sync).toMatch(/uses: supabase\/setup-cli@\S+\n\s+with:\n\s+version: \$\{\{ env\.SUPABASE_CLI_VERSION \}\}/);
  });

  // A floating version has no number for the pin pattern to catch.
  it("is never latest in anything under .github", () => {
    const floating = files(".github").filter((file) =>
      /version:\s*["']?latest\b/.test(readFileSync(path.join(REPO, file), "utf-8")),
    );
    expect(floating).toEqual([]);
  });
});
