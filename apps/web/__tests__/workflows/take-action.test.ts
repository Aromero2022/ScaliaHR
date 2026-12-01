import { beforeEach, describe, expect, it, vi } from "vitest";
import { messages } from "@/lib/i18n/es-MX";

/**
 * D59 (PR 6b): the Home's «Tomar acción» Server Actions without a database.
 * listMyTakeAction spends a read token before anything else, answers a failed
 * or thrown read with the request id (never an empty card, D45) and hands
 * over the dates as text in the tenant's zone (D42). actFromHome spends a
 * write token first and lets only approve and reject reach the engine (its
 * zod enum), and never revalidates a path. Which requests come back, and who
 * the engine lets act, is tested against the database
 * (workflow-take-action.test.ts).
 */

const calls = {
  limitRead: vi.fn(),
  limitWrite: vi.fn(),
  currentUser: vi.fn(),
  loadTakeAction: vi.fn(),
  timeZone: vi.fn(),
  safeError: vi.fn(),
  actOnWorkflow: vi.fn(),
  revalidatePath: vi.fn(),
};

vi.mock("next/cache", () => ({ revalidatePath: (...a: unknown[]) => calls.revalidatePath(...a) }));
vi.mock("@/lib/rate-limit", () => ({ limitRead: () => calls.limitRead(), limitWrite: () => calls.limitWrite() }));
vi.mock("@/lib/auth/current-user", () => ({ currentUserOrError: () => calls.currentUser() }));
vi.mock("@/lib/workflows/inbox", () => ({ loadInbox: vi.fn(), loadTakeAction: (...a: unknown[]) => calls.loadTakeAction(...a) }));
vi.mock("@/lib/tenant/get-tenant-time-zone", () => ({ getTenantTimeZone: (...a: unknown[]) => calls.timeZone(...a) }));
vi.mock("@/lib/errors/safe-error", () => ({ safeError: (...a: unknown[]) => calls.safeError(...a) }));
vi.mock("@/lib/workflows/engine", () => ({
  WORKFLOW_ACTIONS: ["approve", "reject", "send_back", "comment", "delegate", "resubmit", "cancel"],
  actOnWorkflow: (...a: unknown[]) => calls.actOnWorkflow(...a),
}));

const { actFromHome, listMyTakeAction } = await import("@/app/(protected)/inbox/actions");
const { formatInstant } = await import("@/lib/format/dates");

const row = {
  id: "4f6b6a3e-2c1d-4b5a-9e8f-1a2b3c4d5e6f",
  title: "Cambio de puesto",
  subjectName: "Gabriela Ruiz",
  initiatorName: "Pedro Sánchez",
  step: 2,
  receivedAt: "2026-11-30T15:00:00Z",
  objectType: "ec_job_information",
};
const requestId = row.id;

beforeEach(() => {
  vi.clearAllMocks();
  calls.limitRead.mockResolvedValue(null);
  calls.limitWrite.mockResolvedValue(null);
  calls.currentUser.mockResolvedValue({ user: { id: "user-1", tenant_id: "tenant-1", position_id: null }, error: null });
  calls.loadTakeAction.mockResolvedValue({ data: { rows: [row], counts: new Map([["ec_job_information", 7]]), total: 7, truncated: false }, failure: null });
  calls.timeZone.mockResolvedValue({ timeZone: "America/Mexico_City" });
  calls.safeError.mockImplementation(async (_event: string, _error: unknown, message: string) => `${message} Código: req-1`);
  calls.actOnWorkflow.mockResolvedValue({ success: true, data: { status: "approved" } });
});

describe("listMyTakeAction (D59, PR 6b)", () => {
  it("spends a read token first: refused, it reads nothing", async () => {
    calls.limitRead.mockResolvedValue("Demasiadas solicitudes. Espera un momento.");
    expect(await listMyTakeAction()).toEqual({ success: false, error: "Demasiadas solicitudes. Espera un momento." });
    expect(calls.currentUser).not.toHaveBeenCalled();
    expect(calls.loadTakeAction).not.toHaveBeenCalled();
  });

  it("reads the session's own approvals, groups them by type and puts each date in the tenant's zone, as text", async () => {
    const result = await listMyTakeAction();
    expect(calls.loadTakeAction).toHaveBeenCalledWith("user-1");
    expect(calls.timeZone).toHaveBeenCalledWith("tenant-1");
    const { objectType: _type, ...item } = row;
    expect(result).toEqual({
      success: true,
      data: {
        groups: [
          {
            type: "ec_job_information",
            label: "Cambios de puesto",
            module: "Empleados",
            count: 7,
            items: [{ ...item, receivedAt: formatInstant(row.receivedAt, "America/Mexico_City") }],
          },
        ],
        total: 7,
        truncated: false,
      },
    });
  });

  it("with nothing waiting it hands over an empty list without reading the tenant's time zone", async () => {
    calls.loadTakeAction.mockResolvedValue({ data: { rows: [], counts: new Map(), total: 0, truncated: false }, failure: null });
    expect(await listMyTakeAction()).toEqual({ success: true, data: { groups: [], total: 0, truncated: false } });
    expect(calls.timeZone).not.toHaveBeenCalled();
  });

  it("a limiter that throws is the card's error too: the Home's early start never rejects", async () => {
    const error = new Error("limiter down");
    calls.limitRead.mockRejectedValue(error);
    expect(await listMyTakeAction()).toEqual({ success: false, error: `${messages.takeAction.loadError} Código: req-1` });
    expect(calls.safeError).toHaveBeenCalledWith("take_action.read", error, messages.takeAction.loadError);
  });

  it("without an employee row it says there is no session; a failed row read keeps its own message", async () => {
    calls.currentUser.mockResolvedValue({ user: null, error: null });
    expect(await listMyTakeAction()).toEqual({ success: false, error: messages.workflowErrors.noSession });
    calls.currentUser.mockResolvedValue({ user: null, error: "No se pudo cargar. Código: req-2" });
    expect(await listMyTakeAction()).toEqual({ success: false, error: "No se pudo cargar. Código: req-2" });
    expect(calls.loadTakeAction).not.toHaveBeenCalled();
  });

  it("a failed read is the card's error with the request id, never an empty card", async () => {
    const error = new Error("boom");
    calls.loadTakeAction.mockResolvedValue({ data: null, failure: { event: "take_action.requests", error } });
    expect(await listMyTakeAction()).toEqual({ success: false, error: `${messages.takeAction.loadError} Código: req-1` });
    expect(calls.safeError).toHaveBeenCalledWith("take_action.requests", error, messages.takeAction.loadError);
  });

  it("a throw anywhere in the read is the card's error too, so the rest of the Home still renders", async () => {
    const error = new Error("time zone down");
    calls.timeZone.mockRejectedValue(error);
    expect(await listMyTakeAction()).toEqual({ success: false, error: `${messages.takeAction.loadError} Código: req-1` });
    expect(calls.safeError).toHaveBeenCalledWith("take_action.read", error, messages.takeAction.loadError);
  });
});

describe("actFromHome (D59, PR 6b)", () => {
  it("spends a write token first: refused, nothing reaches the engine", async () => {
    calls.limitWrite.mockResolvedValue("Demasiados intentos. Espera un momento.");
    expect(await actFromHome("approve", { requestId })).toEqual({ success: false, error: "Demasiados intentos. Espera un momento." });
    expect(calls.actOnWorkflow).not.toHaveBeenCalled();
  });

  it("its zod enum lets approve and reject through to the engine, with the input as it came", async () => {
    expect(await actFromHome("approve", { requestId })).toEqual({ success: true, data: { status: "approved" } });
    expect(calls.actOnWorkflow).toHaveBeenLastCalledWith("approve", { requestId });
    await actFromHome("reject", { requestId, comment: "Falta el soporte" });
    expect(calls.actOnWorkflow).toHaveBeenLastCalledWith("reject", { requestId, comment: "Falta el soporte" });
  });

  it.each(["send_back", "comment", "delegate", "resubmit", "cancel", "Approve", "approve ", "", null, undefined, 1, {}, ["approve"]])(
    "refuses %j before the engine",
    async (action) => {
      expect(await actFromHome(action, { requestId })).toEqual({ success: false, error: messages.workflowErrors.invalidInput });
      expect(calls.actOnWorkflow).not.toHaveBeenCalled();
    },
  );

  it("hands back the engine's message, request id included, as it is", async () => {
    calls.actOnWorkflow.mockResolvedValue({ success: false, error: "Esta solicitud no espera una acción tuya. Código: req-9" });
    expect(await actFromHome("approve", { requestId })).toEqual({ success: false, error: "Esta solicitud no espera una acción tuya. Código: req-9" });
  });

  it("never revalidates a path, on success or on failure (D59, PR 6)", async () => {
    await actFromHome("approve", { requestId });
    calls.actOnWorkflow.mockResolvedValue({ success: false, error: "x" });
    await actFromHome("reject", { requestId });
    expect(calls.revalidatePath).not.toHaveBeenCalled();
  });
});
