import { describe, expect, it } from "vitest";
import { sourceFiles } from "../static/source-exports";

/**
 * D18 (Phase 11, PR 7c): who reaches the theme's database functions.
 *   - public.theme_publish, theme_restore and theme_reset run only in
 *     lib/theme/theme-admin.ts, and only «Tema»'s Server Actions import it:
 *     they ask limitWrite, zod, AAL2 and can() before any of them runs.
 *   - public.tenant_theme, which shows the published preset of any tenant to
 *     prisma_app, runs only in lib/theme/get-tenant-theme.ts, which asks it for
 *     the session's own tenant.
 * Comments are left out of the search: only code calls a function.
 */

const ADMIN = "lib/theme/theme-admin.ts";
const ACTIONS = "app/(protected)/admin-center/theme/actions.ts";
const files = sourceFiles();

function code(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");
}

const callers = (fn: string) =>
  files.filter(({ source }) => new RegExp(`public\\.${fn}\\s*\\(`).test(code(source))).map(({ rel }) => rel);

describe("the theme's database functions (D18, PR 7c)", () => {
  it("publish, restore and reset run only in theme-admin.ts", () => {
    for (const fn of ["theme_publish", "theme_restore", "theme_reset"]) expect(callers(fn), fn).toEqual([ADMIN]);
  });

  it("only «Tema»'s Server Actions import theme-admin.ts", () => {
    const importers = files
      .filter(({ rel, source }) => rel !== ADMIN && /from\s+["'](?:@\/lib\/theme\/|\.\/)theme-admin["']/.test(source))
      .map(({ rel }) => rel);
    expect(importers).toEqual([ACTIONS]);
  });

  it("tenant_theme runs only in get-tenant-theme.ts", () => {
    expect(callers("tenant_theme")).toEqual(["lib/theme/get-tenant-theme.ts"]);
  });
});
