import ts from "typescript";
import type { TenantModule } from "@/lib/tenant/module-flags";

/**
 * D64 (PR 3d): the module each page, Server Action file and route belongs to,
 * or «plataforma» with its reason. module-guard-coverage.test.ts fails when a
 * file is not here, and when a module's file does not ask for its module first.
 */
export type Owner = { module: TenantModule } | { platform: string };

const ec: Owner = { module: "ec" };
const pmgm: Owner = { module: "pmgm" };
const tih: Owner = { module: "tih" };
const lms: Owner = { module: "lms" };
const ADMIN: Owner = { platform: "Admin Center: configures the company and shows the modules that are off too (the user's decision 3 of 2026-12-29)" };
const ACCOUNT: Owner = { platform: "The person's session, password, MFA and preferences: no module is rented for them" };
const PUBLIC: Owner = { platform: "Before signing in or without a session: no tenant to ask about" };
const WORKFLOW: Owner = { platform: "The inbox is every module's: the database freezes each request by its type's module (workflow_object_type_active)" };
const CORE: Owner = { platform: "The app's shell, shared by every module" };

const P = "app/(protected)/";
const A = `${P}admin-center/`;

export const OWNERS: Record<string, Owner> = {
  // ─── Modules ───
  [`${P}employees/page.tsx`]: ec,
  [`${P}employees/[id]/page.tsx`]: ec,
  [`${P}employees/[id]/actions.ts`]: ec,
  [`${P}org-chart/page.tsx`]: ec,
  [`${P}performance/page.tsx`]: pmgm,
  [`${P}performance/actions.ts`]: pmgm,
  [`${P}skills-hub/page.tsx`]: tih,
  [`${P}skills-hub/actions.ts`]: tih,
  [`${P}lms/page.tsx`]: lms,
  [`${P}lms/launch/route.ts`]: lms,

  // ─── The platform ───
  [`${P}dashboard/page.tsx`]: { platform: "The Inicio is everyone's; its goals and scores ask for pmgm (home-profile-modules.test.ts)" },
  [`${P}profile/page.tsx`]: { platform: "The person's own data; its scores and feedback ask for pmgm (home-profile-modules.test.ts)" },
  [`${P}inbox/page.tsx`]: WORKFLOW,
  [`${P}inbox/[requestId]/page.tsx`]: WORKFLOW,
  [`${P}inbox/actions.ts`]: WORKFLOW,
  [`${P}mfa/enroll/page.tsx`]: ACCOUNT,
  [`${P}mfa/verify/page.tsx`]: ACCOUNT,
  [`${P}mfa/actions.ts`]: ACCOUNT,
  [`${P}profile/appearance/page.tsx`]: ACCOUNT,
  [`${P}profile/appearance/actions.ts`]: ACCOUNT,
  [`${P}profile/notifications/page.tsx`]: ACCOUNT,
  [`${P}profile/notifications/actions.ts`]: ACCOUNT,
  [`${P}profile/password/page.tsx`]: ACCOUNT,
  [`${A}page.tsx`]: ADMIN,
  [`${A}actions.ts`]: ADMIN,
  [`${A}arco/page.tsx`]: { platform: "ARCO: the person's right over their data does not depend on what is rented (decision 6 of 2026-12-29)" },
  [`${A}arco/actions.ts`]: { platform: "ARCO: the person's right over their data does not depend on what is rented (decision 6 of 2026-12-29)" },
  [`${A}audit-log/page.tsx`]: ADMIN,
  [`${A}company-settings/page.tsx`]: ADMIN,
  [`${A}company-settings/actions.ts`]: ADMIN,
  [`${A}configure-objects/page.tsx`]: ADMIN,
  [`${A}configure-objects/[object]/page.tsx`]: ADMIN,
  [`${A}configure-objects/actions.ts`]: ADMIN,
  [`${A}login-policy/page.tsx`]: ADMIN,
  [`${A}login-policy/actions.ts`]: ADMIN,
  [`${A}manage-data/page.tsx`]: ADMIN,
  [`${A}manage-data/[object]/page.tsx`]: ADMIN,
  [`${A}manage-data/[object]/[id]/page.tsx`]: ADMIN,
  [`${A}manage-data/actions.ts`]: ADMIN,
  [`${A}manage-groups/page.tsx`]: ADMIN,
  [`${A}manage-groups/actions.ts`]: ADMIN,
  [`${A}manage-roles/page.tsx`]: ADMIN,
  [`${A}manage-roles/actions.ts`]: ADMIN,
  [`${A}modules/page.tsx`]: ADMIN,
  [`${A}modules/actions.ts`]: ADMIN,
  [`${A}notifications/page.tsx`]: ADMIN,
  [`${A}notifications/[event]/[locale]/page.tsx`]: ADMIN,
  [`${A}notifications/actions.ts`]: ADMIN,
  [`${A}picklists/page.tsx`]: ADMIN,
  [`${A}picklists/[code]/page.tsx`]: ADMIN,
  [`${A}picklists/actions.ts`]: ADMIN,
  [`${A}rate-limits/page.tsx`]: ADMIN,
  [`${A}theme/page.tsx`]: ADMIN,
  [`${A}theme/assistant/page.tsx`]: ADMIN,
  [`${A}theme/actions.ts`]: ADMIN,
  [`${A}user-accounts/page.tsx`]: ADMIN,
  [`${A}user-accounts/actions.ts`]: ADMIN,
  [`${A}user-accounts/mfa-reset/actions.ts`]: ADMIN,
  [`${A}user-accounts/reset-link/actions.ts`]: ADMIN,
  [`${A}user-accounts/reset/actions.ts`]: ADMIN,
  [`${A}user-permissions/page.tsx`]: ADMIN,
  [`${A}user-permissions/actions.ts`]: ADMIN,
  [`${A}workflows/page.tsx`]: ADMIN,
  [`${A}workflows/[definitionId]/page.tsx`]: ADMIN,
  [`${A}workflows/stalled/page.tsx`]: ADMIN,
  [`${A}workflows/actions.ts`]: ADMIN,
  "lib/admin/create-tenant.ts": { platform: "Creates the tenant: it has no modules yet" },
  "lib/tenant/actions.ts": CORE,
  "app/page.tsx": CORE,
  "app/api/brand/[fileId]/[sha256]/route.ts": CORE,
  "app/api/colleagues/route.ts": { platform: "The search for people, shared by every module's forms and ⌘K" },
  "app/api/files/[fileId]/route.ts": { platform: "Stored files: each file's own rule decides (D75); today only the theme's" },
  "app/api/health/route.ts": PUBLIC,
  "app/api/mdf/export/route.ts": ADMIN,
  "app/api/picklists/export/route.ts": ADMIN,
  "app/api/session/route.ts": ACCOUNT,
  "app/api/theme/images/[space]/route.ts": ADMIN,
  "app/auth/confirm/page.tsx": PUBLIC,
  "app/auth/confirm/actions.ts": PUBLIC,
  "app/login/page.tsx": PUBLIC,
  "app/login/actions.ts": PUBLIC,
  "app/login/forgot/page.tsx": PUBLIC,
  "app/login/brand/[fileId]/[sha256]/route.ts": PUBLIC,
  "app/password-change/page.tsx": ACCOUNT,
  "app/password-change/actions.ts": ACCOUNT,
  "app/unsubscribe/page.tsx": PUBLIC,
  "app/unsubscribe/actions.ts": PUBLIC,
  "app/unsubscribe/done/page.tsx": PUBLIC,
  "app/unsubscribe/one-click/route.ts": PUBLIC,
};

const PERMISSION_CALLS = new Set(["can", "canAny", "canMany", "canFields"]);
/** The tenant of the verified token, as each file names it; never one built in the call. */
const TENANTS = new Set(["claims.tenantId", "ctx.tenantId", "tenantId"]);
const HTTP_METHOD = /^(GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS)$/;

type Entry = { name: string; body: ts.Node };

/** What a browser can reach in the file: the page's default export, the route's methods or every exported action. */
function entries(file: ts.SourceFile, rel: string): Entry[] {
  const kind = /page\.tsx$/.test(rel) ? "page" : /route\.ts$/.test(rel) ? "route" : "action";
  const found: Entry[] = [];
  for (const statement of file.statements) {
    const modifiers = ts.canHaveModifiers(statement) ? (ts.getModifiers(statement) ?? []).map((m) => m.kind) : [];
    if (!modifiers.includes(ts.SyntaxKind.ExportKeyword)) continue;
    const isDefault = modifiers.includes(ts.SyntaxKind.DefaultKeyword);
    if (ts.isFunctionDeclaration(statement) && statement.body) {
      const name = isDefault ? "default" : (statement.name?.text ?? "?");
      if (kind === "page" ? isDefault : kind === "route" ? HTTP_METHOD.test(name) : true) found.push({ name, body: statement.body });
    } else if (ts.isVariableStatement(statement)) {
      for (const d of statement.declarationList.declarations) {
        const init = d.initializer;
        const name = d.name.getText(file);
        if (init && (ts.isArrowFunction(init) || ts.isFunctionExpression(init)) && (kind === "action" || (kind === "route" && HTTP_METHOD.test(name)))) {
          found.push({ name, body: init.body });
        }
      }
    }
  }
  return found;
}

function exits(statement: ts.Statement, file: ts.SourceFile): boolean {
  const last = ts.isBlock(statement) ? statement.statements.at(-1) : statement;
  if (!last) return false;
  if (ts.isReturnStatement(last) || ts.isThrowStatement(last)) return true;
  return ts.isExpressionStatement(last) && ts.isCallExpression(last.expression) && ["redirect", "notFound"].includes(last.expression.expression.getText(file));
}

/** The module of `if (!(await isModuleEnabled(<tenant>, "<module>"))) <exit>`, or null when the statement is anything else. */
function guardOf(statement: ts.Statement, file: ts.SourceFile): string | null {
  if (!ts.isIfStatement(statement) || statement.elseStatement) return null;
  const not = statement.expression;
  if (!ts.isPrefixUnaryExpression(not) || not.operator !== ts.SyntaxKind.ExclamationToken) return null;
  const awaited = ts.isParenthesizedExpression(not.operand) ? not.operand.expression : not.operand;
  if (!ts.isAwaitExpression(awaited) || !ts.isCallExpression(awaited.expression)) return null;
  const call = awaited.expression;
  const [tenant, module] = call.arguments;
  if (call.expression.getText(file) !== "isModuleEnabled" || !tenant || !module || !ts.isStringLiteral(module)) return null;
  return TENANTS.has(tenant.getText(file)) && exits(statement.thenStatement, file) ? module.text : null;
}

function callsPermission(node: ts.Node): boolean {
  if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && PERMISSION_CALLS.has(node.expression.text)) return true;
  return ts.forEachChild(node, (child) => callsPermission(child) || undefined) ?? false;
}

/** Why the file does not ask for `module` first: one line per page, action or method; empty when every one does. */
export function guardProblems(source: string, rel: string, module: TenantModule): string[] {
  const file = ts.createSourceFile(rel, source, ts.ScriptTarget.Latest, true, rel.endsWith("x") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  const imported = file.statements.some(
    (s) => ts.isImportDeclaration(s) && (s.moduleSpecifier as ts.StringLiteral).text === "@/lib/tenant/module-enabled" && /\bisModuleEnabled\b/.test(s.importClause?.getText(file) ?? ""),
  );
  if (!imported) return ["isModuleEnabled is not imported from @/lib/tenant/module-enabled"];
  const found = entries(file, rel);
  if (found.length === 0) return ["nothing exported is recognized"];
  return found.flatMap(({ name, body }) => {
    const statements = ts.isBlock(body) ? [...body.statements] : [];
    const at = statements.findIndex((s) => guardOf(s, file) !== null);
    if (at === -1) return [`${name}: no check of the module that ends the request`];
    const asked = guardOf(statements[at], file);
    if (asked !== module) return [`${name}: asks for ${asked}, its module is ${module}`];
    if (statements.slice(0, at).some(callsPermission)) return [`${name}: asks for the permission before the module`];
    return [];
  });
}
