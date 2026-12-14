import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import ts from "typescript";
import { sourceFiles } from "./source-exports";

/**
 * D70 (Phase 11): no notice is shown before the page goes to another one (or
 * loads again). Its 5 s (TOAST_MS) start on the page that is leaving, and the
 * navigation can take longer: the creations in «Gestionar datos» lost it twice
 * in CI (admin-job-structures.spec.ts), and Next 15.5's router can hold a
 * navigation (D66). A saved change that goes to another page leaves the notice
 * for that page (fullNavigate, or fullReload for the same one) and the page
 * says it once it has loaded (ReloadNotice).
 *
 * Read with the TypeScript AST: in one function body (a nested function is
 * its own), a toast (`toast.success(...)`) that comes before a navigation in
 * the source: the router's push, replace or back, a `location` assign, replace
 * or reload, or fullNavigate / fullReload. Whatever lies between them, and
 * whatever the toast's argument holds.
 */

const ROUTER_METHODS = new Set(["push", "replace", "back"]);
const LOCATION_METHODS = new Set(["assign", "replace", "reload"]);
const FULL_LOADS = new Set(["fullNavigate", "fullReload"]);

type Call = "toast" | "navigation" | null;

function kindOf(call: ts.CallExpression, file: ts.SourceFile): Call {
  const callee = call.expression;
  if (ts.isIdentifier(callee)) return FULL_LOADS.has(callee.text) ? "navigation" : null;
  if (!ts.isPropertyAccessExpression(callee)) return null;
  const method = callee.name.text;
  const target = callee.expression.getText(file);
  if (method === "success" && /(^|\.)toast$/.test(target)) return "toast";
  if (ROUTER_METHODS.has(method) && /(^|\.)router$/.test(target)) return "navigation";
  if (LOCATION_METHODS.has(method) && /(^|\.)location$/.test(target)) return "navigation";
  return null;
}

/** How many times a source shows a toast and then, in the same function, navigates or loads the page again. */
export function toastsBeforeNavigation(source: string, fileName = "file.tsx"): number {
  const kind = fileName.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  const file = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true, kind);
  let found = 0;
  const bodies: ts.Node[] = [file];
  const collect = (node: ts.Node) => {
    if (ts.isFunctionLike(node)) bodies.push(node);
    ts.forEachChild(node, collect);
  };
  ts.forEachChild(file, collect);
  for (const body of bodies) {
    let toasted = false;
    const walk = (node: ts.Node) => {
      if (node !== body && ts.isFunctionLike(node)) return;
      // A call's arguments run before the call itself.
      ts.forEachChild(node, walk);
      if (!ts.isCallExpression(node)) return;
      const call = kindOf(node, file);
      if (call === "toast") toasted = true;
      else if (call === "navigation" && toasted) {
        found += 1;
        toasted = false;
      }
    };
    walk(body);
  }
  return found;
}

const inFunction = (body: string) => `function done() {\n${body}\n}`;

describe("a notice is said by the page a saved change goes to (D70)", () => {
  it("no source shows a toast and then navigates or loads the page again", () => {
    const hits = sourceFiles()
      .filter(({ rel, source }) => toastsBeforeNavigation(source, rel) > 0)
      .map(({ rel }) => rel);
    expect(hits).toEqual([]);
  });

  // The five places this PR moved to fullNavigate, as they were.
  it.each([
    ["mdf-list.tsx (PR 5b)", `toast.success(m.created(label));\n              router.push(recordHref(object, created.id));`],
    [
      "picklist-list.tsx (PR 4b)",
      `toast.success(p.created(labelEs.trim()));\n      // The Dialog stays busy until the new page replaces this one.\n      router.push(\`/admin-center/picklists/\${result.data.code}\`);`,
    ],
    ["create-workflow.tsx (PR 5f)", `toast.success(c.done);\n      router.push(\`/admin-center/workflows/\${result.data.definitionId}\`);`],
    ["workflow-editor.tsx, new version", `toast.success(t.newVersionDone(created.version));\n        router.push(\`\${LIST}/\${created.definitionId}\`);`],
    ["workflow-editor.tsx, deleted draft", `toast.success(done.message);\n    if (done.to) router.push(done.to);`],
  ])("finds the shape it forbids: %s", (_case, body) => {
    expect(toastsBeforeNavigation(inFunction(body))).toBe(1);
  });

  it.each([
    ["a statement between them", `toast.success(t.saved);\n  setBusy(false);\n  onClose();\n  router.replace(next);`],
    ["a ';' in the toast's argument", "toast.success(`Creamos ${[a, b].join(';')}.`);\n  router.push(href);"],
    ["a condition with a call in it", `toast.success(t.saved);\n  if (done.to(x) && ready()) router.back();`],
    ["a block", `toast.success(t.saved);\n  if (a) { router.push(b); }`],
    ["a full load after it", `toast.success(t.saved);\n  fullNavigate(href, t.saved);`],
    ["the location", `toast.success(t.saved);\n  window.location.assign(href);`],
    ["a reload", `props.toast.success(t.saved);\n  location.reload();`],
    ["a string that opens like a comment", `const glob = "src/**/*.ts";\n  toast.success(t.saved);\n  router.push(href);`],
  ])("finds it with %s", (_case, body) => {
    expect(toastsBeforeNavigation(inFunction(body))).toBe(1);
  });

  it.each([
    ["a toast on the same page", `toast.success(t.saved);\n    focusAfter.current = [ROUTE_HEADING];`],
    ["a full load with its notice", `fullNavigate(href, m.created(label));`],
    ["a navigation with no toast", `onGo();\n    router.push(option.href);`],
    [
      "a toast after the navigation (the editor's done effect)",
      `if (done.to) {\n fullNavigate(done.to, done.message);\n return;\n }\n toast.success(done.message);\n onDone();`,
    ],
    ["a toast in a nested function", `const say = () => toast.success(t.saved);\n  router.push(href);`],
  ])("is not that shape: %s", (_case, body) => {
    expect(toastsBeforeNavigation(inFunction(body))).toBe(0);
  });
});

// The login form and every component that saves import the writer: an import of the check (zod) there would put zod
// back on /login and on every protected page (D69, D70 «Mechanism»). The check is loaded on demand by ReloadNotice.
describe("the pending notice's writer carries no zod (D70)", () => {
  it("full-reload.ts imports only types", () => {
    const path = join(process.cwd(), "src/lib/navigation/full-reload.ts");
    const file = ts.createSourceFile(path, readFileSync(path, "utf8"), ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
    const runtime = file.statements
      .filter(ts.isImportDeclaration)
      .filter((statement) => !statement.importClause?.isTypeOnly)
      .map((statement) => statement.moduleSpecifier.getText(file));
    expect(runtime).toEqual([]);
  });

  it("only ReloadNotice loads the check, and with import()", () => {
    const users = sourceFiles()
      .filter(({ source }) => /navigation\/pending-notice["']/.test(source))
      .map(({ rel, source }) => ({ rel, eager: /^import(?!\s+type)[^;]*navigation\/pending-notice["']/m.test(source) }));
    expect(users.filter(({ eager }) => eager)).toEqual([]);
    expect(users.map(({ rel }) => rel)).toEqual(["components/navigation/reload-notice.tsx"]);
  });
});
