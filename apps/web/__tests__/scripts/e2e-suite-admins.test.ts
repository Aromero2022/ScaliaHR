import { describe, expect, it } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { E2E_ACCOUNTS, E2E_SUITE_ADMINS } from "../../../../scripts/e2e-accounts.mjs";
import { SUITE_ADMIN_KEYS } from "../e2e/support/env";

/**
 * D66 (PR 5c): every suite that reads «Gestionar datos» or the Picklist Center
 * signs in with its own administrator. Those pages spend the reader's «api»
 * bucket (30 a minute per person and tenant) on every render, and with one
 * administrator for the whole run a suite ran out on another suite's reads.
 * A static check of the e2e sources against the accounts map: it fails if a
 * spec that opens those pages has no administrator of its own, if two of them
 * share one, if one signs in with another administrator, or if any other file
 * uses theirs.
 *
 * D66 (PR 5f), stricter: the stalled requests' page needs its own
 * administrator too. A reassignment there changes who approves a request, so
 * a suite that reached it with a shared account could move another suite's
 * inbox and Home counts.
 *
 * D66 (PR 5g), stricter: «Avisos de la empresa» joins the spending pages, and
 * every page of the app that calls limitRead() must be one of those two lists,
 * so a new spending page cannot be left out of this check.
 */

const E2E_DIR = path.resolve(__dirname, "../e2e");
/**
 * Pages that spend the «api» bucket on every render (limitRead); «Configurar objetos» since PR 5e, «Avisos de la empresa»
 * since PR 5g, «Configuración de la empresa» since PR 6a (D68), «Contraseña e inicio de sesión» since PR 6b-3 (D68),
 * «Cuentas de usuario» since PR 6d-1 (D68).
 */
const SPENDING_PAGES = /\/admin-center\/(manage-data|picklists|configure-objects|notifications|company-settings|login-policy|user-accounts|theme)\b/;
/** D66 (PR 5f): pages whose writes change another account's work: the stalled requests' reassignment. */
const REASSIGNING_PAGES = /\/admin-center\/workflows\/stalled\b/;
/** Files that name every account by design: the list itself and the logins. */
const LISTS = new Set(["support/env.ts", "login.setup.ts"]);

type Spec = { userId: string; appRole: string; totp: boolean; adminGroup?: boolean };
const ACCOUNTS: Readonly<Record<string, Spec>> = E2E_ACCOUNTS;
const SUITES: Readonly<Record<string, string>> = E2E_SUITE_ADMINS;
const isAccount = (key: string) => Object.hasOwn(ACCOUNTS, key);
const isAdmin = (key: string) => isAccount(key) && ACCOUNTS[key].appRole === "hr_admin";
/** D18 (PR 7c): a suite's own administrator counts as one wherever she shows up, hr_admin or not (adminTema). */
const OWNERS = new Set(Object.values(SUITES));
const isSuiteAdmin = (key: string) => isAdmin(key) || OWNERS.has(key);

/** The source without comments, so a mention in one neither counts nor hides a use. */
function code(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .split("\n")
    .map((line) => line.replace(/(^|[^:"'`\\])\/\/.*$/, "$1"))
    .join("\n");
}

/** The accounts a file names: as a string ("adminMotivos"), a property (accounts.admin) or destructured ({ admin }). */
function accountsIn(source: string): Set<string> {
  const text = code(source);
  const found = new Set<string>();
  const add = (key: string) => isAccount(key) && found.add(key);
  for (const [, key] of text.matchAll(/["'`](\w+)["'`]/g)) add(key);
  for (const [, key] of text.matchAll(/\baccounts\??\.(\w+)/g)) add(key);
  for (const [, names] of text.matchAll(/\{([^{}]*)\}\s*=\s*[^;\n]*\baccounts\b/g)) {
    for (const name of names.split(",")) add(name.split(":")[0].trim());
  }
  return found;
}

/** What breaks the rule, for a set of e2e sources (file → text) and the suites' map. */
function violations(sources: Record<string, string>, suites: Record<string, string>): string[] {
  const problems: string[] = [];
  const owners = new Map<string, string[]>();
  for (const [suite, owner] of Object.entries(suites)) owners.set(owner, [...(owners.get(owner) ?? []), suite]);
  for (const [owner, list] of owners) if (list.length > 1) problems.push(`${owner} is shared by ${list.join(", ")}`);
  for (const suite of Object.keys(suites)) if (!Object.hasOwn(sources, suite)) problems.push(`${suite} is in the map but not among the specs`);
  for (const [file, source] of Object.entries(sources)) {
    if (LISTS.has(file)) continue;
    const admins = [...accountsIn(source)].filter(isSuiteAdmin).sort();
    const own = suites[file];
    if (own !== undefined) {
      for (const key of admins) if (key !== own) problems.push(`${file} signs in with ${key}, not its own ${own}`);
      if (!admins.includes(own)) problems.push(`${file} never signs in with its own ${own}`);
    } else {
      if (SPENDING_PAGES.test(code(source))) problems.push(`${file} opens a page that spends the «api» bucket without an administrator of its own`);
      if (REASSIGNING_PAGES.test(code(source))) problems.push(`${file} opens the stalled requests without an administrator of its own`);
      for (const key of admins) if (owners.has(key)) problems.push(`${file} uses ${key}, the administrator of ${owners.get(key)?.join(", ")}`);
    }
  }
  return problems;
}

/** D18 (PR 7c): the administrator of «Tema»'s suite; and (PR 7g-3) the one of its assistant's, with the timed run. */
const THEME_ADMINS = { "admin-theme.spec.ts": "adminTema", "theme-assistant.spec.ts": "adminAsistente" };

const APP_DIR = path.resolve(__dirname, "../../src/app");

/** D66 (PR 5g): the route of every page of the app whose code calls limitRead(), its route groups left out. */
function spendingRoutes(dir = APP_DIR, route = ""): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...spendingRoutes(full, /^\(.*\)$/.test(entry.name) ? route : `${route}/${entry.name}`));
    else if (entry.name === "page.tsx" && /\blimitRead\(/.test(code(readFileSync(full, "utf-8")))) out.push(route || "/");
  }
  return out;
}

function e2eSources(dir = E2E_DIR, prefix = ""): Record<string, string> {
  const out: Record<string, string> = {};
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const rel = prefix + entry.name;
    if (entry.isDirectory()) Object.assign(out, e2eSources(path.join(dir, entry.name), `${rel}/`));
    else if (entry.name.endsWith(".ts")) out[rel] = readFileSync(path.join(dir, entry.name), "utf-8");
  }
  return out;
}

describe("e2e: one administrator per suite of «Gestionar datos» and the Picklist Center (D66, PR 5c)", () => {
  it("finds no violation in the e2e sources", () => {
    expect(violations(e2eSources(), SUITES)).toEqual([]);
  });

  it("covers every page that spends the «api» bucket on its render (PR 5g)", () => {
    const routes = spendingRoutes();
    // The check reads the pages it guards: the notices' pages are among them.
    expect(routes).toEqual(expect.arrayContaining(["/admin-center/notifications", "/admin-center/notifications/[event]/[locale]"]));
    expect(routes.filter((route) => !SPENDING_PAGES.test(route) && !REASSIGNING_PAGES.test(route))).toEqual([]);
  });

  it("names the same administrators as support/env.ts, which login.setup.ts signs in", () => {
    expect([...SUITE_ADMIN_KEYS].sort()).toEqual(Object.values(SUITES).sort());
    expect(Object.values(SUITES)).not.toContain("admin");
  });

  it("gives each of those administrators the admin's role, TOTP (AAL2) and the All Administrators group", () => {
    for (const key of Object.values(SUITES)) {
      if (Object.values(THEME_ADMINS).includes(key)) continue;
      expect(ACCOUNTS[key], key).toMatchObject({ appRole: ACCOUNTS.admin.appRole, totp: true, adminGroup: true });
    }
  });

  // D18 (PR 7c), the exception: «Tema» opens with admin.manage_theme alone (the user's answer 5), so its suite's
  // administrator is an employee outside All Administrators, with TOTP all the same (an administrator-category key asks
  // AAL2 everywhere, D63 G4). PR 7g-3 (the user's answer of 2026-12-26): exactly two, each by its name, and each the
  // administrator of one suite: «Tema»'s and its assistant's.
  it("gives the administrators of «Tema» and of its assistant, the only two exceptions, an employee's role with TOTP and no administrator group (PR 7c, 7g-3)", () => {
    expect(Object.entries(SUITES).filter(([, key]) => ACCOUNTS[key]?.adminGroup !== true)).toEqual(Object.entries(THEME_ADMINS));
    for (const key of Object.values(THEME_ADMINS)) {
      expect(ACCOUNTS[key], key).toEqual({ email: expect.any(String), userId: expect.any(String), appRole: "employee", totp: true });
    }
    expect(new Set(Object.values(THEME_ADMINS).map((key) => ACCOUNTS[key]?.userId)).size).toBe(2);
  });

  describe("fails on what it guards against", () => {
    const own = `test.use({ storageState: async ({}, provide) => provide(storageStatePath("adminMotivos")) });
      await page.goto("/admin-center/manage-data/event_reason");`;
    const map = { "a.spec.ts": "adminMotivos", "b.spec.ts": "adminLector" };
    const lector = `const SUITE_ADMIN = "adminLector"; await page.goto("/admin-center/picklists/x");`;

    it("passes a suite that signs in with its own administrator", () => {
      expect(violations({ "a.spec.ts": own, "b.spec.ts": lector }, map)).toEqual([]);
    });

    it("two suites with one administrator", () => {
      expect(violations({ "a.spec.ts": own, "b.spec.ts": own }, { "a.spec.ts": "adminMotivos", "b.spec.ts": "adminMotivos" })).toContain(
        "adminMotivos is shared by a.spec.ts, b.spec.ts",
      );
    });

    it("a suite that signs in with the shared admin", () => {
      expect(violations({ "a.spec.ts": own.replace("adminMotivos", "admin"), "b.spec.ts": lector }, map)).toEqual([
        "a.spec.ts signs in with admin, not its own adminMotivos",
        "a.spec.ts never signs in with its own adminMotivos",
      ]);
    });

    it("another file that uses a suite's administrator, destructured or as a property", () => {
      const sources = {
        "a.spec.ts": own,
        "b.spec.ts": lector,
        "c.spec.ts": "const { adminMotivos: a } = e2eAccounts().accounts;",
        "support/d.ts": "const email = e2eAccounts().accounts?.adminLector.email;",
      };
      expect(violations(sources, map)).toEqual([
        "c.spec.ts uses adminMotivos, the administrator of a.spec.ts",
        "support/d.ts uses adminLector, the administrator of b.spec.ts",
      ]);
    });

    it("a spec that opens those pages without an administrator of its own", () => {
      const sources = { "a.spec.ts": own, "b.spec.ts": lector, "c.spec.ts": 'const GENDER = "/admin-center/picklists/gender";' };
      expect(violations(sources, map)).toEqual(["c.spec.ts opens a page that spends the «api» bucket without an administrator of its own"]);
    });

    it("a spec that opens «Configurar objetos» without an administrator of its own (PR 5e)", () => {
      const sources = { "a.spec.ts": own, "b.spec.ts": lector, "c.spec.ts": 'await page.goto("/admin-center/configure-objects/location");' };
      expect(violations(sources, map)).toEqual(["c.spec.ts opens a page that spends the «api» bucket without an administrator of its own"]);
    });

    it("a spec that opens «Avisos de la empresa» without an administrator of its own (PR 5g)", () => {
      const sources = { "a.spec.ts": own, "b.spec.ts": lector, "c.spec.ts": 'await page.goto("/admin-center/notifications/workflow.assigned/es-MX");' };
      expect(violations(sources, map)).toEqual(["c.spec.ts opens a page that spends the «api» bucket without an administrator of its own"]);
      // The person's own notices are not that page.
      expect(violations({ "a.spec.ts": own, "b.spec.ts": lector, "c.spec.ts": 'await page.goto("/profile/notifications");' }, map)).toEqual([]);
    });

    it("a spec that opens the stalled requests without an administrator of its own (PR 5f)", () => {
      const sources = { "a.spec.ts": own, "b.spec.ts": lector, "c.spec.ts": 'await page.goto("/admin-center/workflows/stalled");' };
      expect(violations(sources, map)).toEqual(["c.spec.ts opens the stalled requests without an administrator of its own"]);
      // The workflows' list and editor are not that page.
      const list = { "a.spec.ts": own, "b.spec.ts": lector, "c.spec.ts": 'await page.goto("/admin-center/workflows"); await page.goto("/admin-center/workflows/x");' };
      expect(violations(list, map)).toEqual([]);
    });

    it("ignores comments, so a mention neither counts nor hides a use", () => {
      const commented = `// storageStatePath("adminMotivos") and /admin-center/manage-data
        /* "adminLector" */ test.use({ storageState: async ({}, provide) => provide(storageStatePath("admin")) });`;
      expect([...accountsIn(commented)]).toEqual(["admin"]);
      expect(violations({ "a.spec.ts": own, "b.spec.ts": lector, "c.spec.ts": commented }, map)).toEqual([]);
    });
  });
});
