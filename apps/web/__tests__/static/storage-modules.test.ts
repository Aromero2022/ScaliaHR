import { describe, expect, it } from "vitest";
import path from "node:path";
import ts from "typescript";
import { sourceFiles } from "./source-exports";

/**
 * D75 (Phase 11, PR 7a): the StorageAdapter reaches Storage with the S3 keys
 * and signs file links with STORAGE_LINK_SECRET, so its modules stay on the
 * server and its writes stay unused until the PR that uploads (7e):
 * - image.ts, signed-link.ts and store.ts start with `import "server-only"`;
 * - only store.ts builds the object store (the package reads the S3 variables
 *   from the environment it is given), and only signed-link.ts names a storage
 *   variable, the link secret;
 * - outside lib/storage, only the file route imports store.ts, and it takes
 *   readStoredFile alone: no Server Action stores or deletes a file yet; and,
 *   since PR 7c (D18), the login's brand route, which takes readLoginBrandFile
 *   alone.
 * A PR that adds an upload changes this test on purpose.
 *
 * PR 7e-1 (the user's answer 3, still a closed list): the theme's upload route
 * takes storeObject (and the StagedFile type it returns), and
 * lib/theme/theme-images.ts, which the route and «Quitar» call, takes
 * recordStoredFile and softDeleteStoredFile for its transaction. The image
 * slots (image-gate.ts) are server-only too.
 *
 * PR 7e-2a (D18): the session's brand route (/api/brand, the bar's logos and
 * the favicon) takes readPublishedBrandFile alone.
 */

const STORAGE_DIR = "lib/storage/";
const SERVER_ONLY = ["lib/storage/image-gate.ts", "lib/storage/image.ts", "lib/storage/signed-link.ts", "lib/storage/store.ts"];
const FILE_ROUTE = "app/api/files/[fileId]/route.ts";
const BRAND_ROUTE = "app/login/brand/[fileId]/[sha256]/route.ts";
const SESSION_BRAND_ROUTE = "app/api/brand/[fileId]/[sha256]/route.ts";
const UPLOAD_ROUTE = "app/api/theme/images/[space]/route.ts";
const THEME_IMAGES = "lib/theme/theme-images.ts";

const files = sourceFiles();

type Import = { spec: string; names: string[] };

/** What a source imports or re-exports, with the names it takes (`*` for a namespace or a dynamic import). */
function importsOf(text: string): Import[] {
  const file = ts.createSourceFile("m.tsx", text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const found: Import[] = [];
  const visit = (node: ts.Node) => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      const clause = node.importClause;
      const names: string[] = [];
      if (clause?.name) names.push("default");
      const bindings = clause?.namedBindings;
      if (bindings && ts.isNamespaceImport(bindings)) names.push("*");
      if (bindings && ts.isNamedImports(bindings)) {
        for (const element of bindings.elements) names.push((element.propertyName ?? element.name).text);
      }
      found.push({ spec: node.moduleSpecifier.text, names });
    }
    if (ts.isExportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
      found.push({ spec: node.moduleSpecifier.text, names: ["*"] });
    }
    if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword && node.arguments[0] && ts.isStringLiteral(node.arguments[0])) {
      found.push({ spec: node.arguments[0].text, names: ["*"] });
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

/** The first statement of a source, comments skipped. */
function firstStatement(text: string): string {
  const file = ts.createSourceFile("m.ts", text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  return file.statements[0]?.getText(file) ?? "";
}

describe("the StorageAdapter's modules (D75, PR 7a)", () => {
  it("are server-only", () => {
    for (const rel of SERVER_ONLY) {
      const file = files.find((f) => f.rel === rel);
      expect(file, `${rel} is missing`).toBeDefined();
      expect(firstStatement(file!.source), rel).toMatch(/^import ["']server-only["'];?$/);
    }
  });

  it("build the object store in store.ts only, and name a storage variable in signed-link.ts only", () => {
    const builders = files.filter((f) => /\bcreateObjectStore\b|\bstorageConfigFromEnv\b/.test(f.source)).map((f) => f.rel);
    expect(builders).toEqual(["lib/storage/store.ts"]);
    const readers = files.filter((f) => /\bSTORAGE_(?:S3_|LINK_)/.test(f.source)).map((f) => f.rel);
    expect(readers).toEqual(["lib/storage/signed-link.ts"]);
  });

  it("let only the file route and the two brand routes import store.ts from outside lib/storage to read, and the theme's upload alone to write", () => {
    const importers = files
      .filter((f) => !f.rel.startsWith(STORAGE_DIR))
      .flatMap((f) => importsOf(f.source).filter((i) => resolved(f.rel, i.spec) === "lib/storage/store").map((i) => ({ rel: f.rel, names: i.names })));
    // Sorted by path: the list stays closed whatever order the files are read in.
    expect([...importers].sort((a, b) => (a.rel < b.rel ? -1 : 1))).toEqual([
      { rel: SESSION_BRAND_ROUTE, names: ["readPublishedBrandFile"] },
      { rel: FILE_ROUTE, names: ["readStoredFile"] },
      { rel: UPLOAD_ROUTE, names: ["storeObject", "StagedFile"] },
      { rel: BRAND_ROUTE, names: ["readLoginBrandFile"] },
      { rel: THEME_IMAGES, names: ["recordStoredFile", "softDeleteStoredFile", "StagedFile"] },
    ]);
  });

  it("are not imported by a client component, nor is the S3 client's package", () => {
    const serverOnly = new Set(SERVER_ONLY.map((rel) => rel.replace(/\.ts$/, "")));
    const clients = files.filter((f) => /^["']use client["']/m.test(f.source));
    expect(clients.length, "no client component was found").toBeGreaterThan(0);
    for (const file of clients) {
      const named = importsOf(file.source).map((i) => resolved(file.rel, i.spec) ?? i.spec);
      expect(named.filter((m) => serverOnly.has(m) || m === "@scaliahr/storage"), file.rel).toEqual([]);
    }
  });
});
