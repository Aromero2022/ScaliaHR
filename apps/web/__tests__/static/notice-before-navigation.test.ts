import { describe, expect, it } from "vitest";
import { sourceFiles } from "./source-exports";

/**
 * D70 (Phase 11): no notice is shown right before the router goes to another
 * page. Its 5 s (TOAST_MS) start on the page that is leaving, and the
 * navigation can take longer: the creations in «Gestionar datos» lost it twice
 * in CI (admin-job-structures.spec.ts), and Next 15.5's router can hold a
 * navigation (D66). A saved change that goes to another page leaves the notice
 * for that page (fullNavigate, or fullReload for the same one) and the page
 * says it once it has loaded (ReloadNotice).
 */
const TOAST_THEN_ROUTER = /toast\.success\([^;]*\);\s*(?:if\s*\([^)]*\)\s*)?router\.(?:push|replace|back)\(/g;

/** How many times a source shows a toast and then has the router navigate, its comments left out. */
export function toastsBeforeNavigation(source: string): number {
  const code = source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'`])\/\/.*$/gm, "$1");
  return [...code.matchAll(TOAST_THEN_ROUTER)].length;
}

describe("a notice is said by the page a saved change goes to (D70)", () => {
  it("no source shows a toast and then navigates with the router", () => {
    const hits = sourceFiles()
      .filter(({ source }) => toastsBeforeNavigation(source) > 0)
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
  ])("finds the shape it forbids: %s", (_case, source) => {
    expect(toastsBeforeNavigation(source)).toBe(1);
  });

  it("a toast on the same page, or a navigation with no toast, is not that shape", () => {
    expect(toastsBeforeNavigation(`toast.success(t.saved);\n    focusAfter.current = [ROUTE_HEADING];`)).toBe(0);
    expect(toastsBeforeNavigation(`fullNavigate(href, m.created(label));`)).toBe(0);
    expect(toastsBeforeNavigation(`onGo();\n    router.push(option.href);`)).toBe(0);
  });
});
