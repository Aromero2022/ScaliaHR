import { describe, expect, it } from "vitest";
import ts from "typescript";
import { sourceFiles } from "./source-exports";

/**
 * D40 (PR 7c, observation from PR 7b): the border that marks a control must reach 3:1 against the surface
 * behind it (WCAG 1.4.11). The `control` token is checked for that in every preset and mode
 * (contrast.test.ts); `line` is not, and Editorial's `line` gives 1.3:1. So no interactive element may
 * draw its border with `border-line`: it uses `border-control`. A static check because the contrast suite
 * knows tokens, not where a page uses them.
 *
 * Interactive means a <button>, <a>, <Link>, <input>, <select>, <textarea> or <summary>, or any element
 * with onClick (a native <dialog> aside), an interactive role or a tabIndex of 0 or more. Every string in its className counts,
 * conditional branches and cn() arguments included.
 */

const INTERACTIVE_TAGS = new Set(["button", "a", "Link", "input", "select", "textarea", "summary"]);
const INTERACTIVE_ROLES = new Set([
  "button",
  "link",
  "checkbox",
  "radio",
  "switch",
  "tab",
  "menuitem",
  "menuitemcheckbox",
  "menuitemradio",
  "option",
  "textbox",
  "combobox",
  "searchbox",
  "slider",
  "spinbutton",
  "treeitem",
]);
const LINE_BORDER = /(^|[\s:])border-line(?![\w-])/;

function attribute(element: ts.JsxOpeningLikeElement, name: string): ts.JsxAttribute | undefined {
  return element.attributes.properties.find((p): p is ts.JsxAttribute => ts.isJsxAttribute(p) && p.name.getText() === name);
}

function literalValue(attr: ts.JsxAttribute | undefined): string | number | null {
  const init = attr?.initializer;
  if (!init) return null;
  if (ts.isStringLiteral(init)) return init.text;
  if (ts.isJsxExpression(init) && init.expression) {
    const e = init.expression;
    if (ts.isStringLiteral(e) || ts.isNoSubstitutionTemplateLiteral(e)) return e.text;
    if (ts.isNumericLiteral(e)) return Number(e.text);
    if (ts.isPrefixUnaryExpression(e) && e.operator === ts.SyntaxKind.MinusToken && ts.isNumericLiteral(e.operand)) return -Number(e.operand.text);
  }
  return null;
}

function isInteractive(element: ts.JsxOpeningLikeElement): boolean {
  const tag = element.tagName.getText();
  if (INTERACTIVE_TAGS.has(tag)) return true;
  // A native <dialog> is a container: its onClick only closes it from the backdrop, and its border
  // marks no control.
  if (attribute(element, "onClick") && tag !== "dialog") return true;
  const role = literalValue(attribute(element, "role"));
  if (typeof role === "string" && INTERACTIVE_ROLES.has(role)) return true;
  const tabIndex = attribute(element, "tabIndex");
  if (tabIndex) {
    const value = literalValue(tabIndex);
    // A tabIndex that is not a literal may be 0 or more: it counts.
    return typeof value !== "number" || value >= 0;
  }
  return false;
}

/** Every piece of literal text in a className value, behind a condition or not. */
function classStrings(node: ts.Node): string[] {
  const out: string[] = [];
  const visit = (n: ts.Node) => {
    if (ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n)) out.push(n.text);
    else if (ts.isTemplateHead(n) || ts.isTemplateMiddle(n) || ts.isTemplateTail(n)) out.push(n.text);
    ts.forEachChild(n, visit);
  };
  visit(node);
  return out;
}

function lineBordersOnControls(rel: string, source: string): string[] {
  const file = ts.createSourceFile(rel, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const found: string[] = [];
  const visit = (node: ts.Node) => {
    if ((ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) && isInteractive(node)) {
      const className = attribute(node, "className")?.initializer;
      if (className && classStrings(className).some((text) => LINE_BORDER.test(text))) {
        const line = file.getLineAndCharacterOfPosition(node.getStart()).line + 1;
        found.push(`${rel}:${line} <${node.tagName.getText()}>`);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return found;
}

describe("interactive borders (D40, WCAG 1.4.11)", () => {
  it("no interactive element draws its border with border-line", () => {
    const offenders = sourceFiles()
      .filter((f) => f.rel.endsWith(".tsx"))
      .flatMap((f) => lineBordersOnControls(f.rel, f.source));
    expect(offenders).toEqual([]);
  });

  it("catches each form of the rule, and leaves the rest alone", () => {
    const flagged = (jsx: string) => lineBordersOnControls("x.tsx", `const X = () => (${jsx});`).length;
    // Controls by tag, by handler, by role and by tabIndex; a condition, cn() and a template.
    expect(flagged(`<button className="border border-line" />`)).toBe(1);
    expect(flagged(`<Link href="/" className="rounded border-line px-2" />`)).toBe(1);
    expect(flagged(`<input className={cn("border", ok ? "border-line" : "border-control")} />`)).toBe(1);
    expect(flagged(`<div onClick={go} className={\`p-2 \${x} hover:border-line\`} />`)).toBe(1);
    expect(flagged(`<div role="button" className="border-line" />`)).toBe(1);
    expect(flagged(`<li tabIndex={0} className="border-line" />`)).toBe(1);
    expect(flagged(`<li tabIndex={i} className="border-line" />`)).toBe(1);
    // Not controls, or not that border.
    expect(flagged(`<div className="border border-line" />`)).toBe(0);
    expect(flagged(`<dialog onClick={close} className="border border-line" />`)).toBe(0);
    expect(flagged(`<section role="region" className="border-line" />`)).toBe(0);
    expect(flagged(`<li tabIndex={-1} className="border-line" />`)).toBe(0);
    expect(flagged(`<button className="border border-control" />`)).toBe(0);
    expect(flagged(`<button className="border-line-strong" />`)).toBe(0);
  });
});
