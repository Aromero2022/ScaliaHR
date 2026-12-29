import { describe, expect, it } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import ts from "typescript";

/**
 * D18, D40 (PR 7f-3, the loop's point 12): Glass is measured on every protected page of the app, in its three variants.
 * theme-glass-routes.spec.ts lists the pages it walks (ROUTES), and a page that needs a session of its own calls
 * walkGlass() from its suite with its route. This fails when a page under app/(protected) is in neither, so a new page
 * cannot ship unmeasured, and when a listed one is gone or listed twice.
 * PR 7i-2: the list lives in support/protected-routes.ts, which the walk with axe reads too
 * (axe-walk-coverage.test.ts); the walk's spec is checked for a test left out whether or not it holds a route.
 */
const PROTECTED = path.resolve(__dirname, "../../src/app/(protected)");
const E2E = path.resolve(__dirname, "../e2e");
const WALK = "theme-glass-routes.spec.ts";
/** PR 7i-2: where ROUTES is written. */
const LIST = "support/protected-routes.ts";

/** Every page's route: its folder under app/(protected), without route groups. */
function pages(dir = PROTECTED, route = ""): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    if (entry.isDirectory()) return pages(path.join(dir, entry.name), /^\(.*\)$/.test(entry.name) ? route : `${route}/${entry.name}`);
    return entry.name === "page.tsx" ? [route || "/"] : [];
  });
}

interface Walk {
  /** The routes of ROUTES, and those named in a call to walkGlass(). */
  routes: string[];
  /** Whether a loop runs over the whole of ROUTES. */
  loops: boolean;
  /** Calls that leave a test out (skip, fixme, only). */
  left: string[];
}

function read(source: string): Walk {
  const file = ts.createSourceFile("x.ts", source, ts.ScriptTarget.Latest, true);
  const walk: Walk = { routes: [], loops: false, left: [] };
  const visit = (node: ts.Node) => {
    if (ts.isVariableDeclaration(node) && node.name.getText() === "ROUTES" && node.initializer && ts.isArrayLiteralExpression(node.initializer)) {
      for (const element of node.initializer.elements) {
        const property = ts.isObjectLiteralExpression(element) ? element.properties.find((p) => p.name?.getText() === "route") : undefined;
        if (!property || !ts.isPropertyAssignment(property) || !ts.isStringLiteral(property.initializer)) throw new Error(`a route that is not a string: ${element.getText()}`);
        walk.routes.push(property.initializer.text);
      }
    }
    if (ts.isForOfStatement(node) && node.expression.getText() === "ROUTES" && /\bwalkGlass\(page, target\.route,/.test(node.statement.getText())) walk.loops = true;
    if (ts.isCallExpression(node)) {
      const [, route] = node.arguments;
      if (node.expression.getText() === "walkGlass" && route && ts.isStringLiteral(route)) walk.routes.push(route.text);
      if (/^test(\.describe(\.(serial|parallel))?)?\.(skip|fixme|only)$/.test(node.expression.getText())) walk.left.push(node.expression.getText());
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return walk;
}

describe("Glass is measured on every protected page (D18, D40, PR 7f-3)", () => {
  const specs = [...readdirSync(E2E).filter((name) => name.endsWith(".spec.ts")), LIST].map((name) => ({ name, ...read(readFileSync(path.join(E2E, name), "utf-8")) }));

  it("reads the routes of a list and of a call, and what leaves a test out", () => {
    expect(read('const ROUTES = [{ route: "/a", name: "a" }]; for (const target of ROUTES) { await walkGlass(page, target.route, target.name); }')).toEqual({ routes: ["/a"], loops: true, left: [] });
    expect(read('const ROUTES = [{ route: "/a" }]; for (const target of ROUTES.slice(1)) { await walkGlass(page, target.route, "a"); }').loops).toBe(false);
    expect(read('test.skip("x", async () => { await walkGlass(page, "/b", "b"); });')).toEqual({ routes: ["/b"], loops: false, left: ["test.skip"] });
    expect(read('test.describe.serial.only("x", () => {}); test.describe.fixme("y", () => {}); test.describe.serial("z", () => {});').left).toEqual(["test.describe.serial.only", "test.describe.fixme"]);
    expect(() => read("const ROUTES = [other];")).toThrow("a route that is not a string");
  });

  it("walks the app's whole protected tree, each page once", () => {
    const walked = specs.flatMap((s) => s.routes);
    const tree = pages();
    expect(tree.length, "protected pages").toBeGreaterThanOrEqual(39);
    expect(tree.filter((route) => !walked.includes(route)), "protected pages no suite measures with Glass").toEqual([]);
    expect(walked.filter((route) => !tree.includes(route)), "routes that are no page any more").toEqual([]);
    expect(walked.filter((route, i) => walked.indexOf(route) !== i), "routes walked twice").toEqual([]);
  });

  it("runs every one of them", () => {
    expect(specs.find((s) => s.name === WALK)?.loops, `${WALK} runs over the whole list`).toBe(true);
    expect(specs.filter((s) => (s.routes.length > 0 || s.loops || s.name === WALK) && s.left.length > 0).map((s) => `${s.name}: ${s.left.join(", ")}`)).toEqual([]);
    // PR 7i-2: the list the walk runs over is the one read here, and it is written once.
    expect(readFileSync(path.join(E2E, WALK), "utf-8")).toMatch(/^import \{ ROUTES, licenseLms \} from "\.\/support\/protected-routes";$/m);
    expect(specs.filter((s) => s.name !== LIST && s.routes.length >= 38).map((s) => s.name), "another list of every route").toEqual([]);
    expect(specs.find((s) => s.name === LIST)?.routes).toHaveLength(38);
  });
});
