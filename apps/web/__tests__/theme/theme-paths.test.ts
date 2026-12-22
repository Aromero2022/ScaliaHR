import { describe, expect, it } from "vitest";
import { sourceFiles } from "../static/source-exports";

/**
 * D18 (Phase 11, PR 7c): who reaches the theme's database functions.
 *   - public.theme_publish, theme_restore, theme_reset and (PR 7d)
 *     theme_discard_draft run only in
 *     lib/theme/theme-admin.ts, and only «Tema»'s Server Actions import it:
 *     they ask limitWrite, zod, AAL2 and can() before any of them runs.
 *   - public.tenant_theme, which shows the published preset of any tenant to
 *     prisma_app, runs only in lib/theme/get-tenant-theme.ts, which asks it for
 *     the session's own tenant.
 *   - public.login_brand runs only in lib/theme/login-brand.ts, and
 *     public.login_brand_file only in lib/storage/store.ts: the two functions
 *     that answer before any session.
 *   - login-brand.ts is imported only by the page theme and the two login
 *     pages, and it never reads a cookie or the company code: only the host
 *     names the tenant (the user's answers 3 and 6).
 *   - PR 7e-1: what the theme's writes share (lib/theme/theme-write.ts) is
 *     imported by theme-admin.ts and theme-images.ts alone; theme-images.ts,
 *     the draft's images, by the upload route and «Tema»'s Server Actions
 *     alone; and theme-authorize.ts, the actions' check for the route, by
 *     the route alone.
 *   - PR 7e-2a: public.tenant_brand_file, the published logos and favicon of
 *     any tenant to prisma_app, runs only in lib/storage/store.ts, and only
 *     the session's brand route imports that reader: it names the tenant of
 *     the session's claims, never one the request carries.
 * Comments are left out of the search: only code calls a function.
 */

const ADMIN = "lib/theme/theme-admin.ts";
const ACTIONS = "app/(protected)/admin-center/theme/actions.ts";
const IMAGES = "lib/theme/theme-images.ts";
const UPLOAD_ROUTE = "app/api/theme/images/[space]/route.ts";
const files = sourceFiles();

function code(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");
}

const callers = (fn: string) =>
  files.filter(({ source }) => new RegExp(`public\\.${fn}\\s*\\(`).test(code(source))).map(({ rel }) => rel);

describe("the theme's database functions (D18, PR 7c)", () => {
  it("publish, restore, reset and discard run only in theme-admin.ts", () => {
    for (const fn of ["theme_publish", "theme_restore", "theme_reset", "theme_discard_draft"]) expect(callers(fn), fn).toEqual([ADMIN]);
  });

  it("only «Tema»'s Server Actions import theme-admin.ts", () => {
    const importers = files
      .filter(({ rel, source }) => rel !== ADMIN && /from\s+["'](?:@\/lib\/theme\/|\.\/)theme-admin["']/.test(source))
      .map(({ rel }) => rel);
    expect(importers).toEqual([ACTIONS]);
  });

  it("only theme-admin.ts and theme-images.ts import theme-write.ts; only the upload route and the actions import theme-images.ts, and only the route theme-authorize.ts (PR 7e-1)", () => {
    const importersOf = (name: string) =>
      files
        .filter(({ source }) => new RegExp(`from\\s+["'](?:@\\/lib\\/theme\\/|\\.\\/)${name}["']`).test(source))
        .map(({ rel }) => rel)
        .sort();
    expect(importersOf("theme-write")).toEqual([ADMIN, "lib/theme/theme-authorize.ts", IMAGES].sort());
    expect(importersOf("theme-images")).toEqual([ACTIONS, UPLOAD_ROUTE].sort());
    expect(importersOf("theme-authorize")).toEqual([UPLOAD_ROUTE]);
  });

  it("tenant_theme runs only in get-tenant-theme.ts", () => {
    expect(callers("tenant_theme")).toEqual(["lib/theme/get-tenant-theme.ts"]);
  });

  it("login_brand runs only in login-brand.ts, and login_brand_file only in store.ts", () => {
    expect(callers("login_brand")).toEqual(["lib/theme/login-brand.ts"]);
    expect(callers("login_brand_file")).toEqual(["lib/storage/store.ts"]);
  });

  it("tenant_brand_file runs only in store.ts, and the session's brand route takes the tenant from the claims", () => {
    expect(callers("tenant_brand_file")).toEqual(["lib/storage/store.ts"]);
    const route = code(files.find(({ rel }) => rel === "app/api/brand/[fileId]/[sha256]/route.ts")!.source);
    expect(route.match(/readPublishedBrandFile\(([^,]+),/)?.[1]).toBe("tenantId");
    expect(route).toMatch(/const tenantId = \(await getClaims\(\)\)\?\.tenantId;/);
    expect(route).not.toMatch(/searchParams|headers\.get\(["'](?:x-tenant|host)|cookies\(/);
  });

  it("only the page theme and the two login pages import login-brand.ts, which reads the host alone", () => {
    const importers = files
      .filter(({ source }) => /from\s+["'](?:@\/lib\/theme\/|\.\/)login-brand["']/.test(source))
      .map(({ rel }) => rel)
      .sort();
    expect(importers).toEqual(["app/login/forgot/page.tsx", "app/login/page.tsx", "lib/theme/page-theme.ts"]);
    const brand = code(files.find(({ rel }) => rel === "lib/theme/login-brand.ts")!.source);
    expect(brand).not.toMatch(/cookies\(|COMPANY_CODE_COOKIE|requestedTenant|scalia_company/);
    expect(brand).toMatch(/tenantSlugFromHost\(host\)/);
  });
});
