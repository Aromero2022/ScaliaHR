import { describe, expect, it } from "vitest";
import { sourceFiles } from "./source-exports";

/**
 * D59 (PR 7): no Server Action renders the page it was called from again. A
 * revalidatePath or revalidateTag inside an action makes Next 15 put the
 * current page's tree in the action's response, and router.refresh() renders
 * it again after; Next 15.5's router now and then left a segment of it without
 * data and waited forever, so the caller's transition never ended (the
 * inbox's and ⌘K's dialogs stayed busy, 17 of 30 times on main). An action
 * answers with what changed and each screen shows that, or the page loads in
 * full (fullReload).
 *
 * Listed exceptions, each with why it does not render a page that stays:
 */
const ALLOWED: Record<string, string> = {
  // Change the tenant or the session's claims: the layout itself changes (menu, theme, flags). No screen calls them yet;
  // when one does, it loads the next page in full.
  "lib/tenant/actions.ts": "switchTenant: global layout change, no caller",
  "lib/admin/create-tenant.ts": "createTenant: global layout change, no caller",
  // D68 (PR 6a): a saved zone revalidates the tenant's cached zone (D42) after the commit; the screen that called it
  // loads in full right after (fullReload in components/company-settings-form.tsx), so the page it renders is not kept.
  "app/(protected)/admin-center/company-settings/actions.ts": "saved zone: the tenant's cached zone, then a full load",
  // D18 (PR 7c): a change to the published theme revalidates the tenant's cached theme after the commit; the screen
  // loads in full after every saved change (fullReload in components/theme-manager.tsx; fullNavigate after publishing in
  // components/theme-assistant.tsx, PR 7g-3).
  "app/(protected)/admin-center/theme/actions.ts": "published theme: the tenant's cached theme, then a full load",
};

const CALL = /\b(revalidatePath|revalidateTag)\s*\(|\brouter\.refresh\s*\(/g;

/** The revalidating calls of a source, its comments left out. */
export function revalidations(source: string): string[] {
  const code = source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'`])\/\/.*$/gm, "$1");
  return [...code.matchAll(CALL)].map((m) => m[0].replace(/\s*\($/, ""));
}

describe("no action renders the page it was called from again (D59, PR 7)", () => {
  it("no revalidatePath, revalidateTag or router.refresh outside the listed files", () => {
    const hits = sourceFiles()
      .filter(({ rel }) => !(rel in ALLOWED))
      .flatMap(({ rel, source }) => revalidations(source).map((call) => `${rel}: ${call}`));
    expect(hits).toEqual([]);
  });

  it("each exception still does what it was granted for", () => {
    const files = new Map(sourceFiles().map(({ rel, source }) => [rel, source]));
    for (const rel of Object.keys(ALLOWED)) {
      const source = files.get(rel);
      expect(source, rel).toBeDefined();
      expect(revalidations(source ?? "").length, rel).toBeGreaterThan(0);
    }
    expect(files.get("lib/tenant/actions.ts")).toMatch(/revalidatePath\("\/", "layout"\)/);
    expect(files.get("lib/admin/create-tenant.ts")).toMatch(/revalidatePath\("\/", "layout"\)/);
    // D18 (PR 7h-1): the three that change the session (sign-in, the MFA step, sign-out) are no longer exceptions. The
    // next page comes in full, so <html> carries the theme and the preferences of whoever has the session now.
    for (const [rel, call] of [
      ["app/login/login-form.tsx", 'fullNavigate("/dashboard");'],
      ["app/(protected)/mfa/verify/page.tsx", 'fullNavigate(safeNextPath(searchParams.get("next")));'],
      ["components/navigation/app-navigation.tsx", 'fullNavigate("/login");'],
    ]) {
      expect(files.get(rel), rel).toContain(call);
      expect(files.get(rel), rel).not.toMatch(/router\.refresh/);
    }
    const companySettings = files.get("app/(protected)/admin-center/company-settings/actions.ts") ?? "";
    expect(revalidations(companySettings)).toEqual(["revalidateTag"]);
    expect(companySettings).toMatch(/if \(timeZoneChanged\) \{\s*try \{\s*revalidateTag\(tenantTimeZoneTag\(/);
    expect(files.get("components/company-settings-form.tsx")).toMatch(/if \(result\.data\.timeZoneChanged\) \{\s*fullReload\(/);
    // «Tema»: one revalidateTag, of the tenant's theme, inside a try that never says a failure; every success loads in full.
    const theme = files.get("app/(protected)/admin-center/theme/actions.ts") ?? "";
    expect(revalidations(theme)).toEqual(["revalidateTag"]);
    expect(theme).toMatch(/try \{\s*revalidateTag\(tenantThemeTag\(tenantId\)\);\s*\} catch/);
    expect(files.get("components/theme-manager.tsx")).toMatch(/if \(result\.success\) \{\s*fullReload\(result\.data\.message\);\s*return;/);
    // Its assistant (PR 7g-3) publishes too: it goes to «Tema» with a full load.
    const assistant = files.get("components/theme-assistant.tsx") ?? "";
    expect(assistant.match(/actions\.publish\(/g)).toHaveLength(1);
    expect(assistant).toMatch(/actions\.publish\(.*\n\s*if \(result\.success\) fullNavigate\("\/admin-center\/theme", result\.data\.message\);/);
  });

  it("catches each call and leaves comments alone (negative control)", () => {
    expect(revalidations(`revalidatePath("/inbox", "layout");`)).toEqual(["revalidatePath"]);
    expect(revalidations(`revalidateTag(tag)`)).toEqual(["revalidateTag"]);
    expect(revalidations(`  router.refresh();`)).toEqual(["router.refresh"]);
    expect(revalidations(`// the page's refresh (revalidatePath) lands`)).toEqual([]);
    expect(revalidations(`/* revalidatePath("/x") */ const a = 1;`)).toEqual([]);
    expect(revalidations(`const url = "https://example.com";`)).toEqual([]);
  });
});
