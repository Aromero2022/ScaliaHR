import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

/**
 * D64 (Phase 11, PR 3c, option A): nothing keeps the tenant check (D21) or the
 * module flags (D35) across requests, so a suspension or a module switched off
 * is seen by the next request in each of the 2 web processes (D36). This file
 * replaces the test of the 5 s tenant access cache; the behaviour is in
 * __tests__/auth/middleware.test.ts (a suspension refuses the very next
 * request) and __tests__/integration/tenant-module-flags-cache.test.ts (the
 * next read sees a switch), and across the 2 processes in the CI's e2e jobs (D72).
 */
const src = path.join(__dirname, "../src");
const read = (file: string) => readFileSync(path.join(src, file), "utf8");

describe("no cache across requests (D64, PR 3c)", () => {
  it("has no tenant access cache: the middleware looks the tenant up in every request", () => {
    expect(existsSync(path.join(src, "lib/tenant/access-cache.ts"))).toBe(false);
    const middleware = read("lib/supabase/middleware.ts");
    expect(middleware).not.toMatch(/access-cache|tenantAccessCache/);
    expect(middleware).toMatch(/const allowed = await tenantAccessAllowed\(/);
  });

  it("keeps the module flags for one request only: React's cache(), no unstable_cache, no tag", () => {
    const flags = read("lib/tenant/get-module-flags.ts");
    expect(flags).not.toMatch(/unstable_cache|next\/cache|revalidate|moduleFlagsTag/);
    expect(flags).toMatch(/export const getModuleFlags = cache\(/);
  });
});
