import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * D59 (PR 6b): what the Home's «Tomar acción» read costs. Most people have
 * nothing waiting on their approval: for them loadTakeAction asks the
 * database one thing, their live approver assignments, and stops. The client
 * here records each query; which rows come back is RLS's call, tested
 * against the database (workflow-take-action.test.ts).
 */

const queries: string[] = [];
const results: Record<string, unknown[]> = {};

/** A Supabase query builder that records its table and answers with `results[table]`. */
function builder(table: string) {
  queries.push(table);
  const chain: Record<string, unknown> = {};
  for (const method of ["select", "eq", "is", "in", "order", "limit"]) chain[method] = () => chain;
  chain.then = (resolve: (value: unknown) => unknown) => resolve({ data: results[table] ?? [], error: null });
  return chain;
}

vi.mock("@/lib/supabase/server", () => ({ createClient: async () => ({ from: builder }) }));

const { loadTakeAction } = await import("@/lib/workflows/inbox");

beforeEach(() => {
  queries.length = 0;
  for (const key of Object.keys(results)) delete results[key];
});

describe("loadTakeAction's queries (D59, PR 6b)", () => {
  it("with no live approver assignment: one query, and nothing to show", async () => {
    expect(await loadTakeAction("00000000-0000-4000-8000-000000000001")).toEqual({
      data: { rows: [], counts: new Map(), total: 0, truncated: false },
      failure: null,
    });
    expect(queries).toEqual(["workflow_request_assignees"]);
  });

  it("with assignments whose requests no longer wait: two queries", async () => {
    results.workflow_request_assignees = [
      { request_id: "00000000-0000-4000-8000-0000000000a1", step_position: 10, created_at: "2026-11-30T15:00:00Z" },
    ];
    results.workflow_requests = [];
    expect((await loadTakeAction("00000000-0000-4000-8000-000000000001")).data?.rows).toEqual([]);
    expect(queries).toEqual(["workflow_request_assignees", "workflow_requests"]);
  });
});
