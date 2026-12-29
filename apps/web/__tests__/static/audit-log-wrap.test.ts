import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

/**
 * PR 7i-2: «Registro de auditoría» shows what an entry's writer stored: an action code, an entity's id, a
 * description. None of them has to hold a space (an import's id is its 64-character hash), so each wraps anywhere;
 * otherwise the page scrolls sideways at 360 px. pages.spec.ts measures that on the page, with the entries the run
 * happens to have left (CI run 52602038710 failed there after an import); this checks in the source that the three
 * texts carry a class that wraps, whatever the last entries are.
 */
const page = readFileSync(path.resolve(__dirname, "../../src/app/(protected)/admin-center/audit-log/page.tsx"), "utf8");

describe("the audit log wraps a text with no space in it (PR 7i-2)", () => {
  it.each([
    ["the action", /<span className="([^"]*)">\s*\{a\.action\}/],
    ["who, the entity and its id", /<p className="([^"]*)">\s*\{a\.actor_kind/],
    ["the change", /<pre tabIndex=\{0\} className="([^"]*)">\s*\{JSON\.stringify\(a\.diff/],
  ])("%s", (_what, element) => {
    const classes = page.match(element)?.[1].split(" ") ?? [];
    expect(classes.some((name) => name === "wrap-anywhere" || name === "break-all")).toBe(true);
  });
});
