import { describe, expect, it } from "vitest";
import ts from "typescript";
import { sourceFiles } from "./source-exports";

/**
 * D18, D40 (PR 7f-3, the user's answer 1): in Glass's variants «Tarjetas» and «Intenso» a card is a pane of glass.
 * Cards are marked one by one with data-glass-card (globals.css), so one without the mark stays solid: nothing breaks,
 * but the page shows one opaque card among glass ones. So every card, that is every element with a card's radius, a
 * border and the surface color, has the mark, or is named below with the reason it stays solid.
 *
 * And no other element has it: the mark replaces the background, so on a box of another color it would take that
 * color away.
 *
 * A strip (data-glass-strip) is a plain block: its color past the block is a border image, which takes the place of a
 * border of its own, and along a rounded corner the background would show through.
 */

/** Cards without the mark, how many in each file, and why. A new one is added here only with a reason. */
const SOLID: Readonly<Record<string, { count: number; why: string }>> = {
  "components/ui/dialog.tsx": { count: 1, why: "a dialog: always solid (D18)" },
  "app/(protected)/admin-center/arco/arco-panel.tsx": { count: 2, why: "two dialogs: always solid (D18)" },
  "components/ui/toast.tsx": { count: 1, why: "a notice over the page: always solid (D18)" },
  "components/org-tree.tsx": { count: 2, why: "the chart's positions, inside the chart's card, which is the pane" },
  "app/(protected)/mfa/enroll/page.tsx": { count: 1, why: "the manual key, inside the page's strip, which is the pane" },
  "components/login-brand.tsx": { count: 1, why: "the login: no layer there" },
  "app/login/login-form.tsx": { count: 1, why: "the login: no layer there" },
  "app/login/forgot/forgot-form.tsx": { count: 1, why: "the login: no layer there" },
  "app/auth/confirm/confirm-recovery.tsx": { count: 1, why: "outside the shell: no layer there" },
  "app/password-change/page.tsx": { count: 1, why: "outside the shell: no layer there" },
  "app/unsubscribe/shell.tsx": { count: 1, why: "outside the shell: no layer there" },
  "app/error.tsx": { count: 1, why: "replaces the shell: no layer there" },
};

const RADIUS = new Set(["rounded-lg", "rounded-xl", "rounded-2xl"]);

const attribute = (element: ts.JsxOpeningLikeElement, name: string) =>
  element.attributes.properties.find((p): p is ts.JsxAttribute => ts.isJsxAttribute(p) && p.name.getText() === name);

/** The text of every string in `node`, behind a condition or not, and of the file's own constants it names. */
function strings(node: ts.Node, constants: ReadonlyMap<string, ts.Expression>): string[] {
  const out: string[] = [];
  const visit = (n: ts.Node) => {
    if (ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n)) out.push(n.text);
    else if (ts.isTemplateHead(n) || ts.isTemplateMiddle(n) || ts.isTemplateTail(n)) out.push(n.text);
    else if (ts.isIdentifier(n)) {
      const value = constants.get(n.text);
      if (value && (ts.isStringLiteral(value) || ts.isNoSubstitutionTemplateLiteral(value))) out.push(value.text);
    }
    ts.forEachChild(n, visit);
  };
  visit(node);
  return out;
}

interface Found {
  cards: { line: number; marked: boolean }[];
  /** Marks on something that is not a card. */
  misplaced: number[];
  /** Strips with a border or a radius of their own. */
  notPlain: number[];
  /** How many elements are strips. */
  strips: number;
}

function scan(rel: string, source: string): Found {
  const file = ts.createSourceFile(rel, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const constants = new Map<string, ts.Expression>();
  const found: Found = { cards: [], misplaced: [], notPlain: [], strips: 0 };
  const constantsOf = (node: ts.Node) => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) constants.set(node.name.text, node.initializer);
    ts.forEachChild(node, constantsOf);
  };
  constantsOf(file);
  const visit = (node: ts.Node) => {
    if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
      const className = attribute(node, "className")?.initializer;
      const tokens = new Set((className ? strings(className, constants) : []).flatMap((s) => s.split(/\s+/)));
      const card = tokens.has("bg-surface") && tokens.has("border") && [...RADIUS].some((r) => tokens.has(r));
      const marked = attribute(node, "data-glass-card") !== undefined;
      const line = file.getLineAndCharacterOfPosition(node.getStart()).line + 1;
      if (card) found.cards.push({ line, marked });
      else if (marked) found.misplaced.push(line);
      if (attribute(node, "data-glass-strip")) found.strips++;
      if (attribute(node, "data-glass-strip") && [...tokens].some((t) => /^(border(-[trblxyse])?(-\d+)?|rounded(-.+)?)$/.test(t))) found.notPlain.push(line);
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return found;
}

describe("Glass's cards (D18, D40, PR 7f-3)", () => {
  const files = sourceFiles().filter((f) => f.rel.endsWith(".tsx"));
  const scanned = new Map(files.map((f) => [f.rel, scan(f.rel, f.source)]));

  it("reads a card however its classes are written, and asks for its mark", () => {
    const cards = (source: string) => scan("x.tsx", source).cards.map((c) => c.marked);
    expect(cards('const x = <div className="rounded-xl border border-line bg-surface p-6" />;')).toEqual([false]);
    expect(cards('const x = <p data-glass-card className="rounded-lg border border-line bg-surface">t</p>;')).toEqual([true]);
    expect(cards('const CARD = "rounded-xl border bg-surface"; const x = <form className={CARD} />;')).toEqual([false]);
    expect(cards('const x = <div className={`rounded-xl border bg-surface ${tone}`} />;')).toEqual([false]);
    expect(cards('const x = <div className={clsx("rounded-xl border", a ?? "bg-surface border-line")} />;')).toEqual([false]);
    // Another color, a control's radius or no border is not a card.
    expect(cards('const x = <><i className="rounded-lg border bg-surface-muted" /><i className="rounded-md border bg-surface" /><i className="rounded-lg bg-surface" /></>;')).toEqual([]);
    expect(scan("x.tsx", 'const x = <div data-glass-card className="rounded-lg bg-surface-muted" />;').misplaced).toEqual([1]);
    const plain = (className: string) => scan("x.tsx", `const x = <div data-glass-strip className="${className}" />;`).notPlain.length === 0;
    expect(["flex gap-4", "border-b border-line", "border", "rounded-lg", "border-2"].map(plain)).toEqual([true, false, false, false, false]);
  });

  it("have the mark, or a reason to stay solid", () => {
    const unmarked = Object.fromEntries(
      [...scanned].map(([rel, { cards }]) => [rel, cards.filter((c) => !c.marked).map((c) => c.line)] as const).filter(([, lines]) => lines.length > 0),
    );
    const unexplained = Object.entries(unmarked).filter(([rel, lines]) => lines.length !== (SOLID[rel]?.count ?? 0));
    expect(unexplained, "a card needs data-glass-card, or its reason in SOLID").toEqual([]);
    // And no reason outlives its card.
    expect(Object.keys(SOLID).filter((rel) => !(rel in unmarked))).toEqual([]);
  });

  it("leave a strip as a plain block, with no border and no radius of its own", () => {
    expect([...scanned].filter(([, { notPlain }]) => notPlain.length > 0).map(([rel, { notPlain }]) => `${rel}:${notPlain.join(",")}`)).toEqual([]);
  });

  it("have a strip in their place on the states a page shows only when something fails, which no measure in the browser opens", () => {
    for (const rel of ["components/access-denied.tsx", "components/ui/load-error.tsx"]) expect(scanned.get(rel)?.strips, rel).toBe(1);
  });

  it("are the only ones with the mark, and there are many", () => {
    expect([...scanned].filter(([, { misplaced }]) => misplaced.length > 0).map(([rel, { misplaced }]) => `${rel}:${misplaced.join(",")}`)).toEqual([]);
    expect([...scanned.values()].reduce((n, { cards }) => n + cards.filter((c) => c.marked).length, 0)).toBeGreaterThanOrEqual(90);
  });
});
