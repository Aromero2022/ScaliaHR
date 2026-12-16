import { describe, expect, it } from "vitest";
import path from "node:path";
import ts from "typescript";
import { moduleExports, sourceFiles } from "./source-exports";

/**
 * D68 (Phase 11 PR 6e-1, decision 14 and the user's answer of 2026-12-15):
 * the service_role key lives in one server-only module, which makes one call
 * (set a password) and has one importer, the 6e Server Action. Three guards
 * hold it there:
 * - this test: the module starts with `import "server-only"`, is the only file
 *   that names the key's variable, exports one function, calls Auth's admin API
 *   once with `{ password }` and nothing else, and only the action imports it;
 *   the action file exports only its action (no re-export can hand the key's
 *   function to a client);
 * - `server-only` itself breaks the build if a client component imports it;
 * - scripts/check-prod-build.mjs: no client chunk or prerendered page names the
 *   key, its marker or a service_role JWT.
 */

const AUTH_ADMIN = "lib/auth/auth-admin.ts";
const RESET_ACTION = "app/(protected)/admin-center/user-accounts/reset/actions.ts";
const LINK_ACTION = "app/(protected)/admin-center/user-accounts/reset-link/actions.ts";
const MFA_ACTION = "app/(protected)/admin-center/user-accounts/mfa-reset/actions.ts";

const files = sourceFiles();
const source = (rel: string) => {
  const file = files.find((f) => f.rel === rel);
  if (!file) throw new Error(`${rel} is missing`);
  return file.source;
};

/** The module specifiers a source imports or re-exports, statically or with import(). */
function specifiers(text: string): string[] {
  const file = ts.createSourceFile("m.tsx", text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const found: string[] = [];
  const visit = (node: ts.Node) => {
    if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
      found.push(node.moduleSpecifier.text);
    }
    if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword && node.arguments[0] && ts.isStringLiteral(node.arguments[0])) {
      found.push(node.arguments[0].text);
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return found;
}

/** The src-relative module a specifier names from `rel`, without its extension; null for a package. */
function resolved(rel: string, spec: string): string | null {
  const target = spec.startsWith("@/") ? spec.slice(2) : spec.startsWith(".") ? path.posix.join(path.posix.dirname(rel), spec) : null;
  return target === null ? null : path.posix.normalize(target).replace(/\.(?:tsx?|jsx?|mjs)$/, "").replace(/\/index$/, "");
}

/** Whether a source names one of these src-relative modules, by alias or by any relative path. */
const imports = (rel: string, text: string, modules: string[]) => specifiers(text).some((spec) => modules.includes(resolved(rel, spec) ?? ""));
const importsAuthAdmin = (rel: string, text: string) => imports(rel, text, ["lib/auth/auth-admin"]);

describe("the service_role key's module (D68, PR 6e-1)", () => {
  it("starts with import \"server-only\"", () => {
    const file = ts.createSourceFile("m.ts", source(AUTH_ADMIN), ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
    const first = file.statements[0];
    expect(first && ts.isImportDeclaration(first) && ts.isStringLiteral(first.moduleSpecifier) ? first.moduleSpecifier.text : null).toBe(
      "server-only",
    );
    expect(first && ts.isImportDeclaration(first) ? first.importClause : "not an import").toBeUndefined();
  });

  it("is the only file that names the key's variable", () => {
    expect(files.filter((f) => /SUPABASE_SERVICE_ROLE_KEY/.test(f.source)).map((f) => f.rel)).toEqual([AUTH_ADMIN]);
  });

  it("has one importer: the 6e Server Action", () => {
    expect(files.filter((f) => importsAuthAdmin(f.rel, f.source)).map((f) => f.rel)).toEqual([RESET_ACTION]);
  });

  it("finds an importer however it spells the path (positive control of the importer list)", () => {
    expect(importsAuthAdmin("lib/rbp/x.ts", 'import { setAuthUserPassword } from "../auth/auth-admin";')).toBe(true);
    expect(importsAuthAdmin("app/(protected)/x/page.tsx", 'export * from "../../../lib/auth/auth-admin.ts";')).toBe(true);
    expect(importsAuthAdmin("lib/auth/x.ts", 'const m = await import("./auth-admin");')).toBe(true);
    expect(importsAuthAdmin("components/x.tsx", 'import "@/lib/auth/auth-admin";')).toBe(true);
    expect(importsAuthAdmin("lib/auth/x.ts", 'import { a } from "./auth-admin-copy";')).toBe(false);
  });

  it("exports one function, setAuthUserPassword, and nothing else", () => {
    const { functions, unrecognized } = moduleExports(source(AUTH_ADMIN));
    expect(functions.map((f) => f.name)).toEqual(["setAuthUserPassword"]);
    expect(unrecognized).toEqual([]);
    // No type either: nothing of the module is named elsewhere.
    expect(source(AUTH_ADMIN).match(/^export\b.*$/gm)).toEqual([expect.stringMatching(/^export async function setAuthUserPassword\(/)]);
  });

  it("calls Auth's admin API once, to set one account's password, and no other admin method", () => {
    const text = source(AUTH_ADMIN);
    expect(text.match(/\.admin\.\w+/g)).toEqual([".admin.updateUserById"]);
    expect(text.match(/\.auth\.admin\.updateUserById\(authUid, \{ password \}\)/g)).toHaveLength(1);
    // The rules of the password are the tenant's (password-policy.ts), checked before the call.
    expect(text).toMatch(/\bnewPasswordSchema\(policy\)\.safeParse\(password\)/);
  });

  it("never logs the password, the key or Auth's error", () => {
    const text = source(AUTH_ADMIN);
    expect(text).not.toMatch(/\bconsole\.|\breportError\b|\bsafeError\b|\blog\(/);
    expect(text).not.toMatch(/error\.message/);
  });

  it("is reached through an action file that exports only its action, with no re-export", () => {
    const text = source(RESET_ACTION);
    expect(text.startsWith('"use server";')).toBe(true);
    const { functions, unrecognized } = moduleExports(text);
    expect(functions.map((f) => f.name)).toEqual(["setTemporaryPasswordAction"]);
    expect(unrecognized).toEqual([]);
    expect(text).not.toMatch(/^export\s+(?:\*|\{|type\b)/m);
  });

  it("is reached only after the action's token, zod, AAL2 and can() at edit", () => {
    const body = moduleExports(source(RESET_ACTION)).functions[0]!.body;
    const order = ["limitWrite()", ".strict()", "safeParse(input)", 'claims.aal !== "aal2"', 'can(user.id, "admin.reset_user_access", "edit")', "setAuthUserPassword"];
    const text = source(RESET_ACTION);
    expect(text).toContain("z.object({ personId: z.guid() }).strict()");
    const positions = order.filter((part) => part !== ".strict()").map((part) => body.indexOf(part));
    expect(positions.every((p) => p >= 0)).toBe(true);
    expect([...positions].sort((a, b) => a - b)).toEqual(positions);
  });
});

describe("the temporary password's other modules stay on the server (D68, PR 6e-1)", () => {
  it.each(["lib/auth/temporary-password.ts", "lib/auth/temporary-password-admin.ts"])("%s starts with import \"server-only\"", (rel) => {
    expect(source(rel)).toMatch(/^(?:\/\/.*\n)*import "server-only";/);
  });

  it("generates the password with node:crypto, never Math.random", () => {
    const text = source("lib/auth/temporary-password.ts");
    expect(text).toMatch(/from "node:crypto"/);
    expect(text).not.toMatch(/Math\.random/);
  });

  it("no client component imports the reset's server modules", () => {
    const client = files.filter((f) => /^["']use client["']/m.test(f.source));
    const offenders = client.filter((f) =>
      imports(f.rel, f.source, ["lib/auth/auth-admin", "lib/auth/temporary-password", "lib/auth/temporary-password-admin"]),
    );
    expect(offenders.map((f) => f.rel)).toEqual([]);
  });
});

describe("HR's reset link stays without the service_role key (D68, PR 6e-2)", () => {
  it("its action and module do not import the key's module (its one importer stays the 6e-1 action)", () => {
    for (const rel of [LINK_ACTION, "lib/auth/reset-link-admin.ts"]) {
      expect(importsAuthAdmin(rel, source(rel)), rel).toBe(false);
      // On the code alone: the action's comment says why it has no privileged key.
      const code = source(rel).replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
      expect(code, rel).not.toMatch(/service_role|SERVICE_ROLE|\.auth\.admin\b/);
    }
  });

  it("is reached through an action file that exports only its action, with no re-export", () => {
    const text = source(LINK_ACTION);
    expect(text.startsWith('"use server";')).toBe(true);
    const { functions, unrecognized } = moduleExports(text);
    expect(functions.map((f) => f.name)).toEqual(["requestResetLinkAction"]);
    expect(unrecognized).toEqual([]);
    expect(text).not.toMatch(/^export\s+(?:\*|\{|type\b)/m);
  });

  it("asks the database only after the action's token, zod, AAL2 and can() at edit", () => {
    const body = moduleExports(source(LINK_ACTION)).functions[0]!.body;
    expect(source(LINK_ACTION)).toContain("z.object({ personId: z.guid() }).strict()");
    const order = ["limitWrite()", "safeParse(input)", 'claims.aal !== "aal2"', 'can(user.id, "admin.reset_user_access", "edit")', "requestResetLink("];
    const positions = order.map((part) => body.indexOf(part));
    expect(positions.every((p) => p >= 0)).toBe(true);
    expect([...positions].sort((a, b) => a - b)).toEqual(positions);
  });

  it("lib/auth/reset-link-admin.ts starts with import \"server-only\" and no client component imports it", () => {
    expect(source("lib/auth/reset-link-admin.ts")).toMatch(/^(?:\/\/.*\n)*import "server-only";/);
    const client = files.filter((f) => /^["']use client["']/m.test(f.source));
    expect(client.filter((f) => imports(f.rel, f.source, ["lib/auth/reset-link-admin"])).map((f) => f.rel)).toEqual([]);
  });
});

describe("HR's reset of MFA stays without the service_role key (D68, PR 6e-3)", () => {
  it("its action and module do not import the key's module (its one importer stays the 6e-1 action)", () => {
    for (const rel of [MFA_ACTION, "lib/auth/mfa-reset-admin.ts"]) {
      expect(importsAuthAdmin(rel, source(rel)), rel).toBe(false);
      // On the code alone: the action's comment says why it has no privileged key.
      const code = source(rel).replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
      expect(code, rel).not.toMatch(/service_role|SERVICE_ROLE|\.auth\.admin\b|\.mfa\.unenroll\b/);
    }
  });

  it("is reached through an action file that exports only its action, with no re-export", () => {
    const text = source(MFA_ACTION);
    expect(text.startsWith('"use server";')).toBe(true);
    const { functions, unrecognized } = moduleExports(text);
    expect(functions.map((f) => f.name)).toEqual(["resetMfaAction"]);
    expect(unrecognized).toEqual([]);
    expect(text).not.toMatch(/^export\s+(?:\*|\{|type\b)/m);
  });

  it("asks the database only after the action's token, zod, AAL2 and can() at edit", () => {
    const body = moduleExports(source(MFA_ACTION)).functions[0]!.body;
    expect(source(MFA_ACTION)).toContain("z.object({ personId: z.guid() }).strict()");
    const order = ["limitWrite()", "safeParse(input)", 'claims.aal !== "aal2"', 'can(user.id, "admin.reset_user_access", "edit")', "resetMfa("];
    const positions = order.map((part) => body.indexOf(part));
    expect(positions.every((p) => p >= 0)).toBe(true);
    expect([...positions].sort((a, b) => a - b)).toEqual(positions);
  });

  it.each(["lib/auth/mfa-reset-admin.ts", "lib/auth/sign-in-notice.ts"])("%s starts with import \"server-only\" and no client component imports it", (rel) => {
    expect(source(rel)).toMatch(/^(?:\/\/.*\n)*import "server-only";/);
    const client = files.filter((f) => /^["']use client["']/m.test(f.source));
    expect(client.filter((f) => imports(f.rel, f.source, [rel.replace(/\.ts$/, "")])).map((f) => f.rel)).toEqual([]);
  });
});
