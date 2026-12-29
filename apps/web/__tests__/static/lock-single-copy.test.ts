import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";

/**
 * D33: the lockfile has one copy of the Supabase client and of
 * typescript-eslint.
 *
 * Dependabot's PR #191 left the old @supabase/supabase-js at the root, where
 * @supabase/ssr takes it, and put the new one inside each workspace that names
 * it. Two copies are two sets of classes: the types of one are not assignable
 * to the other's, and a `vi.spyOn(AuthClient.prototype, ...)` on the copy a
 * test imports never sees the calls the app makes through the other, so an
 * `expect(sent()).toEqual([])` passes without proving anything. With
 * `overrides` in the root package.json, npm 10.9.4's `npm install` nests an
 * updated workspace dependency instead of replacing the root's, so any update
 * can do it again.
 *
 * - Every @supabase/* and @typescript-eslint/* package is locked once, at the
 *   root.
 * - A workspace names @supabase/supabase-js, @typescript-eslint/eslint-plugin
 *   and @typescript-eslint/parser with the exact version the lockfile has: a
 *   range lets the lockfile move one of them alone (#191 had the plugin on
 *   8.77.0 and the parser on 8.79.0).
 */

type LockEntry = { version?: string; dependencies?: Record<string, string>; devDependencies?: Record<string, string> };

const lock: { packages: Record<string, LockEntry> } = JSON.parse(
  readFileSync(path.resolve(__dirname, "../../../../package-lock.json"), "utf-8"),
);
const entries = Object.entries(lock.packages);

const FAMILIES = ["@supabase/", "@typescript-eslint/"];
const EXACT = ["@supabase/supabase-js", "@typescript-eslint/eslint-plugin", "@typescript-eslint/parser"];

/** "apps/web/node_modules/@scope/name" is "@scope/name"; a workspace's own entry ("apps/web") is null. */
function packageName(lockPath: string): string | null {
  const at = lockPath.lastIndexOf("node_modules/");
  return at === -1 ? null : lockPath.slice(at + "node_modules/".length);
}

const lockedVersion = (name: string) => lock.packages[`node_modules/${name}`]?.version;

describe("one copy of the Supabase client and of typescript-eslint in the lockfile (D33)", () => {
  it.each(FAMILIES)("every %s* package is locked once, at the root", (family) => {
    const paths = entries.map(([lockPath]) => lockPath).filter((lockPath) => packageName(lockPath)?.startsWith(family));
    expect(paths.length).toBeGreaterThan(0);
    expect(paths.filter((lockPath) => lockPath !== `node_modules/${packageName(lockPath)}`)).toEqual([]);
  });

  // `npm ci` refuses a lockfile whose workspace entries differ from the package.json files, so the lockfile's are read.
  it.each(EXACT)("every workspace that names %s gives the exact version the lockfile has", (name) => {
    const named = entries
      .filter(([lockPath]) => packageName(lockPath) === null)
      .map(([workspace, { dependencies, devDependencies }]) => ({ workspace, spec: dependencies?.[name] ?? devDependencies?.[name] }))
      .filter(({ spec }) => spec !== undefined);
    expect(named.length).toBeGreaterThan(0);
    expect(lockedVersion(name)).toMatch(/^\d+\.\d+\.\d+$/);
    expect(named.filter(({ spec }) => spec !== lockedVersion(name))).toEqual([]);
  });

  it("typescript-eslint's plugin and parser are the same version", () => {
    expect(lockedVersion("@typescript-eslint/parser")).toBe(lockedVersion("@typescript-eslint/eslint-plugin"));
  });
});
