import { describe, expect, it } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { E2E_ACCOUNTS, E2E_SUITE_ADMINS } from "../../../../scripts/e2e-accounts.mjs";

/**
 * D66 (PR 5c): every suite that reads «Gestionar datos» or the Picklist Center
 * signs in with its own administrator. Those pages spend the reader's «api»
 * bucket (30 a minute per person and tenant) on every render, and with one
 * administrator for the whole run a suite ran out on another suite's reads.
 * A static check of the specs against the accounts map: it fails if two of
 * those suites share an administrator, if one of them signs in with another
 * administrator, or if any other spec signs in with theirs.
 */

const E2E_DIR = path.resolve(__dirname, "../e2e");

type Spec = { appRole: string; totp: boolean; adminGroup?: boolean };
const ACCOUNTS = E2E_ACCOUNTS as Record<string, Spec>;
const SUITES = E2E_SUITE_ADMINS as Record<string, string>;
const ADMINS = new Set(Object.keys(ACCOUNTS).filter((key) => ACCOUNTS[key].appRole === "hr_admin"));

/** The accounts a spec names: as a string ("adminMotivos") or a property (accounts.admin). */
function accountsIn(source: string): Set<string> {
  const found = new Set<string>();
  for (const [, key] of source.matchAll(/["'`](\w+)["'`]/g)) if (key in ACCOUNTS) found.add(key);
  for (const [, key] of source.matchAll(/\baccounts\.(\w+)/g)) if (key in ACCOUNTS) found.add(key);
  return found;
}

const specs = readdirSync(E2E_DIR).filter((name) => name.endsWith(".spec.ts"));
const read = (name: string) => readFileSync(path.join(E2E_DIR, name), "utf-8");
const adminsOf = (name: string) => [...accountsIn(read(name))].filter((key) => ADMINS.has(key)).sort();

describe("e2e: one administrator per suite of «Gestionar datos» and the Picklist Center (D66, PR 5c)", () => {
  it("names the four suites, each with an administrator of its own", () => {
    expect(Object.keys(SUITES).sort()).toEqual([
      "a11y-lector-virtual.spec.ts",
      "admin-event-reasons.spec.ts",
      "admin-org-data.spec.ts",
      "admin-picklists.spec.ts",
    ]);
    for (const suite of Object.keys(SUITES)) expect(specs).toContain(suite);
    const owners = Object.values(SUITES);
    expect(new Set(owners).size).toBe(owners.length);
    expect(owners).not.toContain("admin");
  });

  it("gives each of those administrators the admin's roles, AAL2 and group", () => {
    const admin = ACCOUNTS.admin;
    for (const key of Object.values(SUITES)) {
      expect(ACCOUNTS[key], key).toMatchObject({ appRole: admin.appRole, totp: true, adminGroup: true });
    }
  });

  it("signs each suite in with its own administrator and no other", () => {
    for (const [suite, owner] of Object.entries(SUITES)) expect(adminsOf(suite), suite).toEqual([owner]);
  });

  it("keeps those administrators out of every other spec", () => {
    const owners = new Set(Object.values(SUITES));
    for (const spec of specs.filter((name) => !(name in SUITES))) {
      expect(adminsOf(spec).filter((key) => owners.has(key)), spec).toEqual([]);
    }
  });

  it("fails when two of those suites share an administrator", () => {
    const shared = new Map<string, string[]>();
    for (const suite of Object.keys(SUITES)) {
      for (const key of adminsOf(suite)) shared.set(key, [...(shared.get(key) ?? []), suite]);
    }
    expect([...shared].filter(([, suites]) => suites.length > 1)).toEqual([]);
  });

  it("finds the account a suite signs in with, so the check above cannot pass by reading nothing", () => {
    const sample = `async function signedIn(browser: Browser, account: "adminMotivos" | "empleada" = "adminMotivos") {}
      test.use({ storageState: async ({}, provide) => provide(storageStatePath("admin")) });
      const email = e2eAccounts().accounts.adminLector.email;`;
    expect([...accountsIn(sample)].sort()).toEqual(["admin", "adminLector", "adminMotivos", "empleada"]);
  });
});
