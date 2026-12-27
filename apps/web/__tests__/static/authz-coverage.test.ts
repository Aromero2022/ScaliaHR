import { describe, it, expect } from "vitest";
import * as fs from "fs";
import * as path from "path";

/**
 * Static analysis: every page.tsx and Server Action (actions.ts) under
 * (protected) must import and call can() — unless explicitly allow-listed.
 *
 * Allowlist rationale:
 *   mfa/*        – MFA enrollment/verification is pre-authorization
 *   profile      – own-profile self-service, visible to every authenticated user
 *   inbox/*      – each person's own pending workflow requests (D59): RLS
 *                  decides what they read and the engine whether a step is
 *                  theirs; no RBP key applies, since everyone may have items
 *   profile/notifications/* – each person's own notices (D59, PR 4): RLS lets
 *                  them read and write only their own rows, like the profile
 *   profile/appearance/* – how each person sees the app (D18, PR 7h-1): RLS
 *                  lets them read and write only their own row
 *   profile/password/page.tsx – each person's own password (D68, PR 6b-2): the
 *                  action (app/password-change/actions.ts) takes no id and
 *                  changes only the session's own account
 *   admin-center/page.tsx – the hub (D62): its layout calls can() for
 *                  admin_center.access, and the page lists the tools of
 *                  usableAdminTools (canMany per tool and action); each tool's
 *                  page calls can() (admin-center/tools.test.ts)
 *   layout.tsx   – calls can() for sidebar filtering, but is not a page/action
 */
const ALLOWLIST = new Set([
  "mfa/enroll/page.tsx",
  "mfa/verify/page.tsx",
  "mfa/actions.ts",
  "profile/page.tsx",
  "inbox/page.tsx",
  "inbox/[requestId]/page.tsx",
  "inbox/actions.ts",
  "profile/notifications/page.tsx",
  "profile/notifications/actions.ts",
  "profile/appearance/page.tsx",
  "profile/appearance/actions.ts",
  "profile/password/page.tsx",
  "admin-center/page.tsx",
]);

const PROTECTED_ROOT = path.resolve(
  __dirname,
  "../../src/app/(protected)",
);

function walk(dir: string, base = ""): string[] {
  const entries: string[] = [];
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const rel = base ? `${base}/${ent.name}` : ent.name;
    if (ent.isDirectory()) {
      entries.push(...walk(path.join(dir, ent.name), rel));
    } else if (ent.name === "page.tsx" || ent.name === "actions.ts") {
      entries.push(rel);
    }
  }
  return entries;
}

describe("authorization coverage", () => {
  const files = walk(PROTECTED_ROOT);

  const pages = files.filter((f) => f.endsWith("page.tsx"));
  const actions = files.filter((f) => f.endsWith("actions.ts"));

  it("finds at least 10 protected pages", () => {
    expect(pages.length).toBeGreaterThanOrEqual(10);
  });

  it("finds at least 3 server actions", () => {
    expect(actions.length).toBeGreaterThanOrEqual(3);
  });

  for (const rel of [...pages, ...actions]) {
    if (ALLOWLIST.has(rel)) continue;

    it(`${rel} imports can()`, () => {
      const content = fs.readFileSync(
        path.join(PROTECTED_ROOT, rel),
        "utf-8",
      );
      const importsCan = /from\s+["']@\/lib\/authz\/can["']/.test(content);
      expect(
        importsCan,
        `${rel} does not import can() from @/lib/authz/can`,
      ).toBe(true);
    });

    it(`${rel} calls can()`, () => {
      const content = fs.readFileSync(
        path.join(PROTECTED_ROOT, rel),
        "utf-8",
      );
      const callsCan = /\bcan\s*\(/.test(content);
      expect(
        callsCan,
        `${rel} imports but never calls can()`,
      ).toBe(true);
    });
  }
});
