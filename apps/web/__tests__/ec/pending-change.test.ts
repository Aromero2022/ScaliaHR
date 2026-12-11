import { beforeEach, describe, expect, it, vi } from "vitest";
import * as fs from "fs";
import * as path from "path";

/**
 * D66 (Phase 11 PR 5h): lib/ec/pending-change.ts sends a change for approval
 * in a transaction with the session's claims (AAL2 included), parses what the
 * database returns with zod, and turns the codes it raises into their text.
 * Every ec_pending.* code the migrations raise has its text, but the submit's
 * own sentinel, which never leaves the database.
 */

const queryRaw = vi.fn();
const asSession = vi.fn((_scope: unknown, fn: (tx: unknown) => unknown) => fn({ $queryRaw: queryRaw, $executeRaw: vi.fn() }));
const safeError = vi.fn(async (_event: string, _error: unknown, fallback?: string) => `${fallback ?? "Error"} Código: req-1`);
const getClaims = vi.fn();
vi.mock("@/lib/workflows/engine", () => ({ asSession: (...a: [unknown, (tx: unknown) => unknown]) => asSession(...a) }));
vi.mock("@/lib/errors/safe-error", () => ({ safeError: (...a: [string, unknown, string?]) => safeError(...a) }));
vi.mock("@/lib/supabase/claims", () => ({ getClaims: () => getClaims() }));

import { Prisma } from "@/lib/db/tenant-client";
import { EC_PENDING_ERROR_MESSAGES, submitPendingChange } from "@/lib/ec/pending-change";
import { messages } from "@/lib/i18n/es-MX";

const REQUEST = "a1000000-0000-0000-0000-000000000001";
const PENDING = "a2000000-0000-0000-0000-000000000002";
const input = { table: "ec_job_information" as const, userId: "e0000000-0000-0000-0000-000000000001", data: { job_title: "Gerente" }, startDate: "2027-01-15", event: "ec.job_change" };
const rawError = (code: string, message: string) =>
  new Prisma.PrismaClientKnownRequestError("Raw query failed", { code: "P2010", clientVersion: "test", meta: { code, message } });

beforeEach(() => {
  queryRaw.mockReset();
  asSession.mockClear();
  safeError.mockClear();
  getClaims.mockResolvedValue({ userId: "auth-1", tenantId: "t1", aal: "aal2" });
});

describe("submitPendingChange", () => {
  it("runs the submit with the session's claims and AAL2, and returns the request", async () => {
    queryRaw.mockResolvedValueOnce([{ r: { request_id: REQUEST, pending_id: PENDING } }]);
    expect(await submitPendingChange(input)).toEqual({ kind: "sent", requestId: REQUEST });
    expect(asSession).toHaveBeenCalledWith({ userId: "auth-1", tenantId: "t1", aal: "aal2" }, expect.any(Function));
  });

  it("at AAL1 the claims carry no aal (the database refuses it: ec_pending.aal2_required)", async () => {
    getClaims.mockResolvedValue({ userId: "auth-1", tenantId: "t1", aal: "aal1" });
    queryRaw.mockRejectedValueOnce(rawError("42501", "ec_pending.aal2_required"));
    expect(await submitPendingChange(input)).toEqual({ kind: "failed", userMessage: `${messages.ecPending.aal2Required} Código: req-1` });
    expect(asSession).toHaveBeenCalledWith({ userId: "auth-1", tenantId: "t1" }, expect.any(Function));
  });

  it("without a tenant in the session, nothing runs", async () => {
    getClaims.mockResolvedValue(null);
    expect(await submitPendingChange(input)).toEqual({ kind: "failed", userMessage: messages.workflowErrors.noSession });
    expect(asSession).not.toHaveBeenCalled();
  });

  it("a refusal of the write's checks comes back whole, DETAIL and HINT included", async () => {
    const refusal = { code: "42501", message: "Not authorized to write ec_job_information for this person", details: "manager_id", hint: null };
    queryRaw.mockResolvedValueOnce([{ r: { refused: refusal } }]);
    expect(await submitPendingChange(input)).toEqual({ kind: "refused", refusal });
  });

  it("a shape the database does not return is a logged error, never trusted", async () => {
    queryRaw.mockResolvedValueOnce([{ r: { request_id: "not-an-id" } }]);
    expect(await submitPendingChange(input)).toEqual({ kind: "failed", userMessage: "Error Código: req-1" });
    expect(safeError).toHaveBeenCalledWith("ec.job_change.pending_shape", expect.anything());
  });

  it("the engine's codes and this module's get their text; anything else safeError's generic one", async () => {
    queryRaw.mockRejectedValueOnce(rawError("P0001", "workflow.already_open"));
    expect(await submitPendingChange(input)).toEqual({ kind: "failed", userMessage: `${messages.workflowErrors.alreadyOpen} Código: req-1` });
    queryRaw.mockRejectedValueOnce(rawError("P0001", "ec_pending.workflow_mismatch"));
    expect(await submitPendingChange(input)).toEqual({ kind: "failed", userMessage: `${messages.ecPending.workflowMismatch} Código: req-1` });
    queryRaw.mockRejectedValueOnce(rawError("XX000", "boom"));
    expect(await submitPendingChange(input)).toEqual({ kind: "failed", userMessage: "Error Código: req-1" });
  });
});

describe("ec_pending codes (D66, PR 5h)", () => {
  it("map exactly the codes the migrations raise, but the submit's sentinel", () => {
    const migrations = path.resolve(__dirname, "../../../../supabase/migrations");
    const raised = new Set<string>();
    for (const file of fs.readdirSync(migrations).filter((f) => f.endsWith(".sql"))) {
      const sql = fs.readFileSync(path.join(migrations, file), "utf8");
      for (const match of sql.matchAll(/MESSAGE\s*=\s*'(ec_pending\.[a-z_0-9]+)'/g)) raised.add(match[1]);
    }
    expect(raised.has("ec_pending.dry_run")).toBe(true);
    raised.delete("ec_pending.dry_run");
    expect(Object.keys(EC_PENDING_ERROR_MESSAGES).sort()).toEqual([...raised].sort());
  });
});
