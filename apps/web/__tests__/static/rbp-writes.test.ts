import { describe, expect, it } from "vitest";
import * as fs from "fs";
import * as path from "path";
import { messages } from "@/lib/i18n/es-MX";
import { moduleExports, sourceFiles } from "./source-exports";

/**
 * D63 (Phase 11, PR 2a): the writes of «Gestionar roles».
 *   - No adminPrisma in lib/rbp or in the role actions: every write goes
 *     through prisma_app with the session's claims, so the policies and the
 *     safeguards apply (adminPrisma, the platform, is exempt from them).
 *   - Only the role actions import the write functions of lib/rbp/roles.ts,
 *     which leave the write token, zod, AAL2 and can() to their caller.
 *   - Every exported write runs in write() (the tenant's lock, one
 *     transaction) and audits what it changes.
 *   - Every rbp.* code a migration raises has its Spanish text, and the map
 *     has no code the database never raises.
 */

const ACTIONS = "app/(protected)/admin-center/manage-roles/actions.ts";
const ROLES = "lib/rbp/roles.ts";
const WRITES = ["createRole", "updateRole", "copyRole", "deactivateRole"];
const files = sourceFiles();
const file = (rel: string) => {
  const found = files.find((f) => f.rel === rel);
  if (!found) throw new Error(`${rel} not found`);
  return found.source;
};

describe("RBP writes (D63, PR 2a)", () => {
  it("never use adminPrisma", () => {
    const offenders = files
      .filter(
        ({ rel }) =>
          rel.startsWith("lib/rbp/") ||
          rel === ACTIONS ||
          rel.startsWith("app/(protected)/admin-center/manage-groups/") ||
          rel.startsWith("app/(protected)/admin-center/user-permissions/") ||
          /^components\/(role|group)-(manager|editor)\.tsx$/.test(rel) ||
          rel === "components/user-permissions-viewer.tsx",
      )
      .filter(({ source }) => /["']@\/lib\/db\/admin-client["']|\badminPrisma\s*[.(]/.test(source))
      .map(({ rel }) => rel);
    expect(offenders).toEqual([]);
  });

  it("are imported only by the role actions", () => {
    const importers = files
      .filter(({ source }) => /from\s+["']@\/lib\/rbp\/roles["']/.test(source))
      .filter(({ source }) => WRITES.some((name) => new RegExp(`\\b${name}\\b`).test(source)))
      .map(({ rel }) => rel);
    expect(importers).toEqual([ACTIONS]);
  });

  it("each run under the tenant's lock in one transaction and write an audit entry", () => {
    const source = file(ROLES);
    const { functions } = moduleExports(source);
    const writes = functions.filter((f) => WRITES.includes(f.name));
    expect(writes.map((f) => f.name).sort()).toEqual([...WRITES].sort());
    for (const write of writes) {
      expect(write.body, write.name).toMatch(/\bwrite\(/);
      expect(write.body, write.name).toMatch(/\baudit\(tx, "ROLE_(CREATED|UPDATED|DELETED)"/);
    }
    // write() takes the lock before running the change.
    expect(source).toMatch(/asSession\(scope, async \(tx\) => \{\s*await lockTenant\(tx, scope\);/);
  });

  it("of groups (PR 2b) are imported only by the group actions, and each runs in write() with its audit entry", () => {
    const groupWrites = ["createGroup", "updateGroup", "copyGroup", "deactivateGroup"];
    const importers = files
      .filter(({ source }) => /from\s+["']@\/lib\/rbp\/groups["']/.test(source))
      .filter(({ source }) => groupWrites.some((name) => new RegExp(`\\b${name}\\b`).test(source)))
      .map(({ rel }) => rel);
    expect(importers).toEqual(["app/(protected)/admin-center/manage-groups/actions.ts"]);
    const source = file("lib/rbp/groups.ts");
    const writes = moduleExports(source).functions.filter((f) => groupWrites.includes(f.name));
    expect(writes.map((f) => f.name).sort()).toEqual([...groupWrites].sort());
    for (const w of writes) {
      expect(w.body, w.name).toMatch(/\bwrite\(/);
      expect(w.body, w.name).toMatch(/\baudit\(tx, "GROUP_(CREATED|UPDATED|DELETED)"/);
    }
    expect(source).toMatch(/asSession\(scope, async \(tx\) => \{\s*await lockTenant\(tx, scope\);/);
  });

  it("of «Ver permisos de usuario» (PR 2b) read and audit in one transaction", () => {
    expect(file("lib/rbp/user-permissions.ts")).toMatch(
      /asSession\(scope, async \(tx\) => \{[\s\S]*rbp_user_permissions[\s\S]*'USER_PERMISSIONS_VIEWED'[\s\S]*\}\);/,
    );
  });

  it("have a Spanish text for every rbp.* code a migration raises, and no other", () => {
    const migrations = path.resolve(__dirname, "../../../../supabase/migrations");
    const raised = new Set<string>();
    for (const name of fs.readdirSync(migrations).filter((f) => f.endsWith(".sql"))) {
      const sql = fs.readFileSync(path.join(migrations, name), "utf8");
      for (const match of sql.matchAll(/MESSAGE\s*=\s*'(rbp\.[a-z_.]+)'/g)) raised.add(match[1]);
      for (const match of sql.matchAll(/RAISE EXCEPTION\s+'(rbp\.[a-z_]+(?:\.[a-z_]+)?)[:']/g)) raised.add(match[1]);
    }
    expect(raised.size).toBeGreaterThan(0);
    expect(Object.keys(messages.rbp.errors).sort()).toEqual([...raised].sort());
  });
});
