import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * D59 (PR 7): two administrators creating the same code at once. The second
 * INSERT meets a unique index on the code; Prisma does not always pass the
 * key's columns in its message (CI once got «Unique constraint failed: »
 * with none, and the generic text came back instead of «code taken»). Any
 * unique violation of a new code is now the code taken; any other failure
 * keeps its own text.
 */

const queryRaw = vi.fn();
const safeError = vi.fn(async (_event: string, _error: unknown, fallback?: string) => `${fallback ?? "Error"} Código: req-1`);
vi.mock("@/lib/workflows/engine", () => ({ asSession: (_scope: unknown, fn: (tx: unknown) => unknown) => fn({ $queryRaw: queryRaw, $executeRaw: vi.fn() }) }));
vi.mock("@/lib/errors/safe-error", () => ({ safeError: (...a: [string, unknown, string?]) => safeError(...a) }));
vi.mock("next/headers", () => ({ headers: async () => new Headers() }));
vi.mock("@/lib/supabase/server", () => ({ createClient: vi.fn() }));

import { Prisma } from "@/lib/db/tenant-client";
import { createWorkflow } from "@/lib/workflows/config";
import { messages } from "@/lib/i18n/es-MX";

const scope = { tenantId: "a0000000-0000-0000-0000-000000000001", actorId: "e0000000-0000-0000-0000-000000000004", authUid: "x" } as never;
const input = { code: "carrera", name: "Carrera", objectType: "ec_job_information" } as never;
const rawError = (code: string, message: string) =>
  new Prisma.PrismaClientKnownRequestError("Raw query failed", { code: "P2010", clientVersion: "test", meta: { code, message } });

beforeEach(() => {
  queryRaw.mockReset();
  safeError.mockClear();
});

describe("createWorkflow under a race (D59, PR 7)", () => {
  it("a unique violation without the key's columns is the code taken", async () => {
    queryRaw.mockResolvedValueOnce([]).mockRejectedValueOnce(rawError("23505", "Unique constraint failed: "));
    expect(await createWorkflow(scope, input)).toEqual({ success: false, error: `${messages.workflowConfig.codeTaken} Código: req-1` });
  });

  it("with the key's columns, the same", async () => {
    queryRaw.mockResolvedValueOnce([]).mockRejectedValueOnce(rawError("23505", "Key (tenant_id, code, version)=(a, carrera, 1) already exists."));
    expect(await createWorkflow(scope, input)).toEqual({ success: false, error: `${messages.workflowConfig.codeTaken} Código: req-1` });
  });

  it("any other failure of the INSERT keeps its own text", async () => {
    queryRaw.mockResolvedValueOnce([]).mockRejectedValueOnce(rawError("42501", "permission denied"));
    expect(await createWorkflow(scope, input)).toEqual({ success: false, error: `${messages.workflowConfig.noPermission} Código: req-1` });
  });
});
