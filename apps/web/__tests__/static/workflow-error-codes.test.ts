import { describe, expect, it } from "vitest";
import * as fs from "fs";
import * as path from "path";
import { WORKFLOW_ERROR_MESSAGES } from "@/lib/workflows/errors";

/**
 * D59: every code the engine's functions raise has its Spanish message, and
 * the map has no code the engine never raises. A code without a message
 * would reach the user as safeError()'s generic text.
 */
const MIGRATIONS = path.resolve(__dirname, "../../../../supabase/migrations");

function raisedCodes(): string[] {
  const codes = new Set<string>();
  for (const file of fs.readdirSync(MIGRATIONS).filter((f) => f.endsWith(".sql"))) {
    const sql = fs.readFileSync(path.join(MIGRATIONS, file), "utf8");
    for (const match of sql.matchAll(/MESSAGE\s*=\s*'(workflow\.[a-z_]+)'/g)) codes.add(match[1]);
  }
  return [...codes].sort();
}

describe("workflow error codes (D59)", () => {
  it("map exactly the codes the migrations raise", () => {
    const raised = raisedCodes();
    expect(raised.length).toBeGreaterThan(0);
    expect(Object.keys(WORKFLOW_ERROR_MESSAGES).sort()).toEqual(raised);
  });
});
