import { describe, expect, it } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import ts from "typescript";
import { SRC, sourceFiles } from "./source-exports";
import { visibleTexts } from "./visible-texts";

/**
 * D18, D40 (PR 7i-1): the icons come from components/ui/icons.tsx, the only
 * file that imports lucide-react, one icon at a time. No other file draws an
 * <svg> but the progress chart, and no text carries a character used as an
 * icon (the user's answer 7 of 2026-12-28 says which ones stay as text).
 */

const ICONS_FILE = "components/ui/icons.tsx";
/** The chart of a goal's progress is not an icon. */
const CHART = "components/performance-dashboard.tsx: <svg> in ProgressRing";
const ONE_ICON = /^lucide-react\/icons\/[a-z0-9]+(-[a-z0-9]+)*$/;

/** Arrows, mathematical, technical, geometric and dingbat characters, emoji, the times sign, the bullet and the single angle quotes. */
const SYMBOL = /[\u00d7\u2022\u2039\u203a\u2190-\u2bff\p{Extended_Pictographic}]/gu;
/** A double angle quote with no pair is an arrow: «Siguiente »». The texts quote with both. */
const LOOSE_QUOTE = /^[^«]*»|«[^»]*$/;
/** Marks a text can be made of on its own: punctuation of the texts around it. */
const PUNCTUATION = /^[\s()[\]{}:.,—…%/*·?]*$/;
/** HTML entities the pages write; any other could be an arrow or a cross. */
const ENTITY = /&(?!(?:middot|nbsp);)#?\w+;/;

/** The symbols that stay as text, how many times, and why. */
const EXPLAINED: Readonly<Record<string, readonly [number, string]>> = {
  "app/(protected)/dashboard/page.tsx: →": [1, "a goal's dates, from one to the other"],
  "app/(protected)/employees/[id]/page.tsx: →": [1, "a record's dates, from one to the other"],
  "components/navigation/command-palette.tsx: ⌘": [1, "the key to press"],
  "components/theme-manager.tsx: ⌘": [1, "the key to press"],
  "components/theme-samples.tsx: ⌘": [1, "the key to press"],
  "lib/i18n/es-MX.ts: ×": [5, "an image's width by its height"],
  "lib/i18n/es-MX.ts: •": [8, "the password's placeholder"],
  "lib/theme/image-error-text.ts: ×": [1, "an image's width by its height"],
};
/** A text made of «?» alone is a character used as an icon but here, where the position has no one. */
const VACANT = "components/org-tree.tsx: «?» alone";

const parse = (rel: string, source: string) =>
  ts.createSourceFile(rel, source, ts.ScriptTarget.Latest, true, rel.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);

/** Each <svg>, with the function that draws it: in JSX, motion's (<m.svg>) too, or with createElement. */
function svgs(rel: string, source: string): string[] {
  const file = parse(rel, source);
  const found: string[] = [];
  const visit = (node: ts.Node, fn: string) => {
    const name = ts.isFunctionDeclaration(node) && node.name ? node.name.text : fn;
    const jsx = (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) && /(^|\.)svg$/.test(node.tagName.getText(file));
    const call = ts.isCallExpression(node) && /(^|\.)createElement(NS)?$/.test(node.expression.getText(file)) && node.arguments.some((a) => ts.isStringLiteral(a) && a.text === "svg");
    if (jsx || call) found.push(`${rel}: <svg> in ${name}`);
    ts.forEachChild(node, (child) => visit(child, name));
  };
  visit(file, "the module");
  return found;
}

/** The misuses of lucide-react: outside icons.tsx any import; in it, any but one icon's default. */
function lucideProblems(rel: string, source: string): string[] {
  const file = parse(rel, source);
  const problems: string[] = [];
  const check = (specifier: ts.Node | undefined, oneDefault: boolean) => {
    if (!specifier || !ts.isStringLiteralLike(specifier) || !/^lucide\b/.test(specifier.text)) return;
    if (rel !== ICONS_FILE) problems.push(`${rel}: imports ${specifier.text}, not ${ICONS_FILE}`);
    else if (!oneDefault || !ONE_ICON.test(specifier.text)) problems.push(`${rel}: ${specifier.text} is not one icon's default import`);
  };
  const visit = (node: ts.Node) => {
    if (ts.isImportDeclaration(node)) check(node.moduleSpecifier, Boolean(node.importClause?.name) && !node.importClause?.namedBindings);
    else if (ts.isExportDeclaration(node)) check(node.moduleSpecifier, false);
    else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) check(node.argument.literal, false);
    else if (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword || node.expression.getText(file) === "require")) check(node.arguments[0], false);
    ts.forEachChild(node, visit);
  };
  visit(file);
  return problems;
}

/** The characters used as icons in a file's strings and texts: «file: what». */
function characters(rel: string, source: string): string[] {
  const all = visibleTexts(source, rel, true);
  const shown = visibleTexts(source, rel, false);
  return [
    ...all.flatMap((text) => [...text.matchAll(SYMBOL)].map(([symbol]) => `${rel}: ${symbol}`)),
    ...all.filter((text) => ENTITY.test(text)).map((text) => `${rel}: the entity ${text.match(ENTITY)![0]}`),
    ...all.filter((text) => /^\s*\+\s*\p{L}/u.test(text)).map(() => `${rel}: a text that starts with «+»`),
    ...shown.filter((text) => LOOSE_QUOTE.test(text)).map((text) => `${rel}: a loose quote in «${text}»`),
    ...shown.filter((text) => !/[\p{L}\p{N}]/u.test(text) && !PUNCTUATION.test(text.replace(SYMBOL, ""))).map((text) => `${rel}: «${text}» alone`),
    ...shown.filter((text) => text.trim() === "?").map(() => `${rel}: «?» alone`),
  ];
}

/** What a stylesheet paints as an icon, out of its comments: a character, written or escaped, or an SVG in a url(). */
const painted = (css: string) => css.replace(/\/\*[\s\S]*?\*\//g, "").match(/[\u00d7\u2022\u2039\u203a\u2190-\u2bff]|\\(?:2[0-9a-f]{3}|d7)\b|image\/svg|\.svg\b/gi) ?? [];

const count = (found: string[]) => found.reduce<Record<string, number>>((all, key) => ({ ...all, [key]: (all[key] ?? 0) + 1 }), {});

describe("the app's icons (D18, D40, PR 7i-1)", () => {
  it("no file draws an <svg> of its own but the progress chart", () => {
    expect(sourceFiles().flatMap(({ rel, source }) => svgs(rel, source))).toEqual([CHART]);
  });

  it("no stylesheet paints one", () => {
    const sheets = readdirSync(SRC, { recursive: true, encoding: "utf-8" }).filter((file) => file.endsWith(".css"));
    expect(sheets).toContain(path.join("app", "globals.css"));
    for (const sheet of sheets) expect(painted(readFileSync(path.join(SRC, sheet), "utf-8")), sheet).toEqual([]);
  });

  it("only icons.tsx imports lucide-react, one icon at a time", () => {
    const files = sourceFiles();
    expect(files.flatMap(({ rel, source }) => lucideProblems(rel, source))).toEqual([]);
    expect(files.find(({ rel }) => rel === ICONS_FILE)!.source.match(/from "lucide-react\/icons\//g)!.length).toBeGreaterThan(20);
  });

  it("its version is exact, and the lock's", () => {
    const read = (file: string) => JSON.parse(readFileSync(path.resolve(__dirname, file), "utf-8"));
    const { dependencies, devDependencies } = read("../../package.json");
    expect(Object.keys({ ...dependencies, ...devDependencies }).filter((name) => /icon|lucide|phosphor|tabler|feather|fontawesome/i.test(name)), "the app has one icon set").toEqual(["lucide-react"]);
    const version: string = dependencies["lucide-react"];
    expect(version).toMatch(/^\d+\.\d+\.\d+$/);
    expect(read("../../../../package-lock.json").packages["node_modules/lucide-react"].version).toBe(version);
  });

  it("its license, ISC and MIT for the icons from Feather, lies beside icons.tsx as the installed package has it", () => {
    const text = (file: string) => readFileSync(path.resolve(__dirname, file), "utf-8");
    const kept = text("../../src/components/ui/icons.LICENSE.txt");
    expect(kept).toBe(text("../../../../node_modules/lucide-react/LICENSE"));
    expect(kept).toMatch(/^ISC License\n\nCopyright \(c\) \d{4} Lucide Icons and Contributors/);
    expect(kept).toMatch(/The MIT License \(MIT\) \(for the icons listed above\)\n\nCopyright \(c\) 2013-present Cole Bemis/);
  });

  it("no character is used as an icon, but those the list explains", () => {
    const found = count(sourceFiles().flatMap(({ rel, source }) => characters(rel, source)));
    expect(found).toEqual({ ...Object.fromEntries(Object.entries(EXPLAINED).map(([key, [times]]) => [key, times])), [VACANT]: 1 });
  });
});

describe("the rules catch each misuse (negative controls)", () => {
  it("an <svg>, in JSX and with createElement", () => {
    expect(svgs("x.tsx", "function Cross() { return <svg><path /></svg>; }")).toEqual(["x.tsx: <svg> in Cross"]);
    expect(svgs("x.tsx", "const Dot = () => <svg />;")).toEqual(["x.tsx: <svg> in the module"]);
    expect(svgs("x.tsx", "function Turn() { return <m.svg><path /></m.svg>; }")).toEqual(["x.tsx: <svg> in Turn"]);
    expect(svgs("x.ts", 'const a = createElement("svg"); const b = document.createElementNS(NS, "svg");')).toHaveLength(2);
    expect(svgs("x.tsx", 'const t = "<svg>"; // <svg>\nconst a = <CloseIcon className="h-4" />;')).toEqual([]);
  });

  it("lucide-react outside icons.tsx, however it is imported", () => {
    for (const source of [
      'import X from "lucide-react/icons/x";',
      'import { X } from "lucide-react";',
      'import type { LucideIcon } from "lucide-react";',
      'export { X } from "lucide-react";',
      'const icons = import("lucide-react/dynamic");',
      'const icons = require("lucide-react");',
      'type Icon = import("lucide-react").LucideIcon;',
    ]) {
      expect(lucideProblems("components/x.tsx", source), source).toHaveLength(1);
    }
  });

  it("in icons.tsx, the whole package or more than one icon's default", () => {
    for (const source of [
      'import { X } from "lucide-react";',
      'import * as icons from "lucide-react";',
      'import * as X from "lucide-react/icons/x";',
      'import icons from "lucide-react/dynamicIconImports";',
      'import { DynamicIcon } from "lucide-react/dynamic";',
      'export * from "lucide-react";',
    ]) {
      expect(lucideProblems(ICONS_FILE, source), source).toHaveLength(1);
    }
    expect(lucideProblems(ICONS_FILE, 'import ChevronDown from "lucide-react/icons/chevron-down";')).toEqual([]);
  });

  it("a character used as an icon, as text, as a string, as an entity or alone", () => {
    const texts = (jsx: string) => characters("x.tsx", `const a = ${jsx};`);
    expect(texts("<span>←&nbsp;</span>")).toEqual(["x.tsx: ←"]);
    expect(texts("<span>{open ? '▾' : '▸'}</span>")).toEqual(["x.tsx: ▾", "x.tsx: ▸"]);
    expect(texts("<button aria-label='Cerrar'>✕</button>")).toEqual(["x.tsx: ✕"]);
    expect(texts("<button aria-label='Cerrar'>×</button>")).toEqual(["x.tsx: ×"]);
    expect(texts('<p className="before:content-[\'→\']">Ver</p>')).toEqual(["x.tsx: →"]);
    expect(texts('<p>{"\\u2713 Jefe directo"}</p>')).toEqual(["x.tsx: ✓"]);
    expect(texts("<span>&rarr;</span>")).toEqual(["x.tsx: the entity &rarr;"]);
    expect(texts("<button>+ Nuevo Rol</button>")).toEqual(["x.tsx: a text that starts with «+»"]);
    expect(texts("<button>+Nuevo Rol</button>")).toEqual(["x.tsx: a text that starts with «+»"]);
    expect(texts("<a>‹ Anterior</a>")).toEqual(["x.tsx: ‹"]);
    expect(texts("<a>Siguiente »</a>")).toEqual(["x.tsx: a loose quote in «Siguiente »»"]);
    expect(texts("<li>• Ventas</li>")).toEqual(["x.tsx: •"]);
    expect(texts("<button>{'+'}</button>")).toEqual(["x.tsx: «+» alone"]);
    expect(texts("<span>?</span>")).toEqual(["x.tsx: «?» alone"]);
    expect(characters("x.ts", 'const t = { next: "Siguiente →", add: "+ Nuevo grupo" };')).toEqual(["x.ts: →", "x.ts: a text that starts with «+»"]);
    expect(texts("<p>1 / 2 · 50 % * (3)… Ana &middot; Ventas</p>")).toEqual([]);
    expect(texts("<span>/</span>")).toEqual([]);
    expect(texts("<p>Crea el primero con «Nuevo workflow».</p>")).toEqual([]);
  });

  it("a character or an SVG in a stylesheet, but not in its comments", () => {
    expect(painted('.a::after { content: "→"; }')).toEqual(["→"]);
    expect(painted('.a::after { content: "\\2192"; }')).toEqual(["\\2192"]);
    expect(painted(".a { background: url(data:image/svg+xml;base64,AA); }")).toEqual(["image/svg"]);
    expect(painted('/* ⌘K → */ .a { content: ""; }')).toEqual([]);
  });
});
