import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { NAV_ITEMS } from "@/lib/navigation/nav-config";
import { moduleFlagKey } from "@/lib/tenant/module-flags";
import { OWNERS, guardProblems } from "./module-guards";
import { isServerActionFile, moduleExports, sourceFiles } from "./source-exports";

/**
 * D64 (PR 3d): every page, Server Action and route belongs to a module or to
 * the platform (module-guards.ts), and a module's asks isModuleEnabled() for
 * its own module before can(), leaving when it is off.
 */
const all = sourceFiles();
const reachable = all.filter(({ rel, source }) => /(^|\/)(page|route)\.tsx?$/.test(rel) || isServerActionFile(source));
const inModule = Object.entries(OWNERS).flatMap(([rel, owner]) => ("module" in owner ? [{ rel, module: owner.module }] : []));
const source = (rel: string) => all.find((f) => f.rel === rel)!.source;

describe("every page, Server Action and route asks for its module (D64, PR 3d)", () => {
  it("assigns each one to a module or to the platform, and names no file that is gone", () => {
    expect(reachable.map(({ rel }) => rel).sort()).toEqual(Object.keys(OWNERS).sort());
    for (const [rel, owner] of Object.entries(OWNERS)) if ("platform" in owner) expect(owner.platform.length, rel).toBeGreaterThan(20);
  });

  it("names each file once: a second entry would quietly replace the first", () => {
    const keys = readFileSync(path.join(__dirname, "module-guards.ts"), "utf-8").match(/^  (\[`[^`]+`\]|"[^"]+"): /gm)!;
    expect(keys).toHaveLength(Object.keys(OWNERS).length);
  });

  it("has no Server Action written inside another file, which this list would not see", () => {
    const inline = all.filter(({ source: s }) => /["']use server["']/.test(s) && !isServerActionFile(s)).map(({ rel }) => rel);
    expect(inline).toEqual([]);
  });

  for (const { rel, module } of inModule) {
    it(`${rel} asks for ${module}`, () => {
      expect(guardProblems(source(rel), rel, module)).toEqual([]);
      if (isServerActionFile(source(rel))) expect(moduleExports(source(rel)).unrecognized).toEqual([]);
    });
  }

  it("covers the eleven actions of the modules", () => {
    const actions = inModule.filter(({ rel }) => isServerActionFile(source(rel))).flatMap(({ rel }) => moduleExports(source(rel)).functions.map((f) => f.name));
    expect(actions.sort()).toEqual(
      [
        "loadActionOptions", "createJobChange", "createCompensationChange", "createPersonalInfoChange",
        "createGoal", "sendFeedback",
        "updateSelfAssessment", "setManagerAssessment", "createSkill", "updateSkill", "updateJobRoleSkill",
      ].sort(),
    );
  });

  it("agrees with the menu: a page the menu hides with a module asks for that module, and no other", () => {
    for (const item of NAV_ITEMS) {
      const owner = OWNERS[`app/(protected)${item.href}/page.tsx`];
      expect(owner, item.href).toBeDefined();
      expect("module" in owner ? moduleFlagKey(owner.module) : undefined, item.href).toBe(item.moduleFlag);
    }
  });
});

describe("negative controls: each of these is reported", () => {
  const IMPORT = 'import { isModuleEnabled } from "@/lib/tenant/module-enabled";\n';
  const GUARD = '  if (!(await isModuleEnabled(claims.tenantId, "tih"))) return { error: "x" };\n';
  const CAN = '  const { allowed } = await can(id, "tih.x", "edit");\n';
  const action = (body: string, name = "a") => `export async function ${name}() {\n${body}}\n`;
  const problems = (code: string, rel = "x/actions.ts") => guardProblems(code, rel, "tih");

  it("accepts the check before the permission, in an action, a page and a route", () => {
    expect(problems(IMPORT + action(GUARD + CAN))).toEqual([]);
    expect(problems(`${IMPORT}export default async function Page() {\n  if (!(await isModuleEnabled(claims.tenantId, "tih"))) redirect("/dashboard");\n${CAN}  return <p />;\n}`, "x/page.tsx")).toEqual([]);
    expect(problems(`${IMPORT}export const dynamic = "x";\nexport async function GET() {\n  const tenantId = typeof claims.tenant_id === "string" ? claims.tenant_id : null;\n  if (!(await isModuleEnabled(tenantId, "tih"))) {\n    return new Response(null, { status: 404 });\n  }\n}`, "x/route.ts")).toEqual([]);
  });

  it.each([
    ["without the check", action(CAN), "a: no check of the module that ends the request"],
    ["one action of two without it", action(GUARD + CAN) + action(CAN, "b"), "b: no check of the module that ends the request"],
    ["after the permission", action(CAN + GUARD), "a: asks for the permission before the module"],
    ["another module", action(GUARD.replace('"tih"', '"lms"')), "a: asks for lms, its module is tih"],
    ["the result ignored", action('  await isModuleEnabled(claims.tenantId, "tih");\n' + CAN), "a: no check of the module that ends the request"],
    ["the result kept and not used", action('  const on = await isModuleEnabled(claims.tenantId, "tih");\n' + CAN), "a: no check of the module that ends the request"],
    ["not awaited: a promise is never false", action('  if (!isModuleEnabled(claims.tenantId, "tih")) return 1;\n'), "a: no check of the module that ends the request"],
    ["not negated", action('  if (await isModuleEnabled(claims.tenantId, "tih")) return 1;\n'), "a: no check of the module that ends the request"],
    ["a branch that goes on", action('  if (!(await isModuleEnabled(claims.tenantId, "tih"))) log("off");\n'), "a: no check of the module that ends the request"],
    ["inside another condition", action(`  if (flag) {\n${GUARD}  }\n`), "a: no check of the module that ends the request"],
    ["with a second condition", action('  if (!(await isModuleEnabled(claims.tenantId, "tih")) && strict) return 1;\n'), "a: no check of the module that ends the request"],
    ["a tenant from the request", action(GUARD.replace("claims.tenantId", "input.tenantId")), "a: no check of the module that ends the request"],
    ["a tenant from the request under the usual name", action("  const tenantId = input.tenantId;\n" + GUARD.replace("claims.", "")), "a: tenantId is not the verified token's"],
    ["a tenant of the request when the token has none", action("  const tenantId = claims.tenantId ?? input.tenantId;\n" + GUARD.replace("claims.", "")), "a: tenantId is not the verified token's"],
    ["a tenant changed after the token's", action("  let tenantId = claims.tenantId;\n  tenantId = input.tenantId;\n" + GUARD.replace("claims.", "")), "a: tenantId is not the verified token's"],
    ["a write with Prisma before it", action("  await prisma.skill.create(x);\n" + GUARD), "a: reads or writes data before the module"],
    ["a write of users before it", action('  await supabase.from("users").update(x);\n' + GUARD), "a: reads or writes data before the module"],
    ["a write before it", action('  await supabase.from("skill_ontology").insert(x);\n' + GUARD), "a: reads or writes data before the module"],
    ["a function of the database before it", action('  const { data } = await supabase.rpc("save", x);\n' + GUARD), "a: reads or writes data before the module"],
    ["a permission asked through an object", action("  await authz.can(1);\n" + GUARD), "a: asks for the permission before the module"],
    ["a wrapped export", action(GUARD) + "export const b = wrap(async () => write());\n", "b: exported in a form this cannot read"],
    ["a function exported by its name", action(GUARD) + "export { b };\n", "b: exported in a form this cannot read"],
    ["everything of another file", action(GUARD) + 'export * from "./more";\n', "*: exported in a form this cannot read"],
    ["an arrow that calls nothing", "export const a = async () => can(1);\n", "a: no check of the module that ends the request"],
  ])("%s", (_what, code, problem) => {
    expect(problems(IMPORT + code)).toEqual([problem]);
  });

  it.each([
    ["wrapped", "export const POST = withAuth(async () => write());"],
    ["by its name", "export const POST = handler;"],
    ["from another file", 'export { POST } from "./handler";'],
    ["taken out of an object", "export const { POST } = handlers;"],
  ])("a second method of a route, %s", (_what, code) => {
    const get = `export async function GET() {\n${GUARD}}\n`;
    expect(problems(IMPORT + get + code, "x/route.ts")).toEqual(["POST: exported in a form this cannot read"]);
  });

  it("a function of the same name from somewhere else, and a file with nothing recognized", () => {
    expect(problems(action(GUARD + CAN))).toEqual(["isModuleEnabled is not imported from @/lib/tenant/module-enabled"]);
    expect(problems(IMPORT + "async function a() {}\n")).toEqual(["nothing exported is recognized"]);
  });
});
