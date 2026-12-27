import { describe, expect, it } from "vitest";
import { readFileSync } from "fs";
import { resolve } from "path";
import { globSync } from "glob";

const PROTECTED_DIR = resolve(__dirname, "../../src/app/(protected)");

const ALLOWLIST = new Set([
  // MFA flow: available to all authenticated users
  "mfa/enroll/page.tsx",
  "mfa/verify/page.tsx",
  "mfa/actions.ts",
  // Own profile: all authenticated users
  "profile/page.tsx",
  // D59: each person's own pending requests; RLS decides what they read and the engine whether a step is theirs
  "inbox/page.tsx",
  "inbox/[requestId]/page.tsx",
  "inbox/actions.ts",
  // D59 (PR 4): each person's own notices; RLS lets them read and write only their own rows
  "profile/notifications/page.tsx",
  "profile/notifications/actions.ts",
  // D18 (PR 7h-1): how each person sees the app; RLS lets them read and write only their own row
  "profile/appearance/page.tsx",
  "profile/appearance/actions.ts",
  // D62: the hub; its layout calls can(admin_center.access) and it lists usableAdminTools (canMany), each tool's page calls can()
  "admin-center/page.tsx",
]);

function relPath(abs: string): string {
  return abs.slice(PROTECTED_DIR.length + 1);
}

describe("can() coverage in (protected) routes", () => {
  const pages = globSync("**/page.tsx", { cwd: PROTECTED_DIR });
  const actions = globSync("**/actions.ts", { cwd: PROTECTED_DIR });
  const files = [...pages, ...actions].sort();

  it("finds at least 10 protected files", () => {
    expect(files.length).toBeGreaterThanOrEqual(10);
  });

  for (const file of files) {
    if (ALLOWLIST.has(file)) {
      it(`${file} is on the explicit allowlist`, () => {
        expect(ALLOWLIST.has(file)).toBe(true);
      });
      continue;
    }

    it(`${file} calls can()`, () => {
      const content = readFileSync(resolve(PROTECTED_DIR, file), "utf-8");
      const hasCan = /\bcan\s*\(/.test(content);
      expect(
        hasCan,
        `${file} does not call can(). Add a guard or add it to the ALLOWLIST in can-coverage.test.ts`,
      ).toBe(true);
    });
  }
});
