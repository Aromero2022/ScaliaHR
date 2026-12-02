import { beforeEach, describe, expect, it, vi } from "vitest";
import { messages } from "@/lib/i18n/es-MX";

/**
 * D59 (PR 5): ⌘K's read of «Mis pendientes». It spends a read token before
 * anything else, answers a failed read with the request id (never an empty
 * list, D45), and hands the palette only what it shows. Which requests come
 * back is RLS's call, tested against the database (workflow-palette.test.ts).
 */

const calls = {
  limitRead: vi.fn(),
  limitWrite: vi.fn(),
  currentUser: vi.fn(),
  loadInbox: vi.fn(),
  loadRequest: vi.fn(),
  safeError: vi.fn(),
  actOnWorkflow: vi.fn(),
  revalidatePath: vi.fn(),
};

vi.mock("next/cache", () => ({ revalidatePath: (...a: unknown[]) => calls.revalidatePath(...a), revalidateTag: (...a: unknown[]) => calls.revalidatePath(...a) }));
vi.mock("@/lib/tenant/get-tenant-time-zone", () => ({ getTenantTimeZone: async () => ({ timeZone: "America/Mexico_City" }) }));
vi.mock("@/lib/rate-limit", () => ({ limitRead: () => calls.limitRead(), limitWrite: () => calls.limitWrite() }));
vi.mock("@/lib/auth/current-user", () => ({ currentUserOrError: () => calls.currentUser() }));
vi.mock("@/lib/workflows/inbox", async () => ({
  loadInbox: (...a: unknown[]) => calls.loadInbox(...a),
  loadRequest: (...a: unknown[]) => calls.loadRequest(...a),
  requestView: (await vi.importActual<typeof import("@/lib/workflows/inbox")>("@/lib/workflows/inbox")).requestView,
}));
vi.mock("@/lib/errors/safe-error", () => ({ safeError: (...a: unknown[]) => calls.safeError(...a) }));
vi.mock("@/lib/workflows/engine", () => ({
  WORKFLOW_ACTIONS: ["approve", "reject", "send_back", "comment", "delegate", "resubmit", "cancel"],
  actOnWorkflow: (...a: unknown[]) => calls.actOnWorkflow(...a),
}));

const { actOnRequest, listMyPending } = await import("@/app/(protected)/inbox/actions");

const row = {
  id: "4f6b6a3e-2c1d-4b5a-9e8f-1a2b3c4d5e6f",
  title: "Cambio de domicilio",
  subjectName: "Gabriela Ruiz",
  status: "pending",
  role: "approver",
  updatedAt: "2026-11-30T15:00:00Z",
  actions: ["approve", "send_back", "reject", "delegate", "comment"],
};

beforeEach(() => {
  vi.clearAllMocks();
  calls.limitRead.mockResolvedValue(null);
  calls.limitWrite.mockResolvedValue(null);
  calls.currentUser.mockResolvedValue({ user: { id: "user-1", tenant_id: "tenant-1", position_id: null }, error: null });
  calls.loadInbox.mockResolvedValue({ data: { rows: [row], truncated: false }, failure: null });
  calls.safeError.mockImplementation(async (_event: string, _error: unknown, message: string) => `${message} Código: req-1`);
});

describe("listMyPending (D59, PR 5)", () => {
  it("spends a read token first: refused, it reads nothing", async () => {
    calls.limitRead.mockResolvedValue("Demasiadas solicitudes. Espera un momento.");
    expect(await listMyPending()).toEqual({ success: false, error: "Demasiadas solicitudes. Espera un momento." });
    expect(calls.currentUser).not.toHaveBeenCalled();
    expect(calls.loadInbox).not.toHaveBeenCalled();
  });

  it("reads the session's own inbox and hands over only what the palette shows: no dates", async () => {
    const result = await listMyPending();
    expect(calls.loadInbox).toHaveBeenCalledWith("user-1");
    expect(result).toEqual({
      success: true,
      data: {
        items: [{ id: row.id, title: row.title, subjectName: row.subjectName, status: "pending", role: "approver", actions: row.actions }],
        truncated: false,
      },
    });
  });

  it("an employee row that could not be read is its safe error (D45); no row is no session", async () => {
    calls.currentUser.mockResolvedValue({ user: null, error: "No se pudo cargar la página. Código: req-2" });
    expect(await listMyPending()).toEqual({ success: false, error: "No se pudo cargar la página. Código: req-2" });
    calls.currentUser.mockResolvedValue({ user: null, error: null });
    expect(await listMyPending()).toEqual({ success: false, error: messages.workflowErrors.noSession });
    expect(calls.loadInbox).not.toHaveBeenCalled();
  });

  it("a failed read is an error with the request id, never an empty list", async () => {
    const failure = { event: "inbox.assignments", error: new Error("boom") };
    calls.loadInbox.mockResolvedValue({ data: null, failure });
    expect(await listMyPending()).toEqual({ success: false, error: `${messages.inbox.loadError} Código: req-1` });
    expect(calls.safeError).toHaveBeenCalledWith("inbox.assignments", failure.error, messages.inbox.loadError);
  });
});

describe("actOnRequest, the palette's write (D59, PR 3 and 5)", () => {
  it("spends a write token first: refused, the engine is not called and the message goes back as is", async () => {
    calls.limitWrite.mockResolvedValue("Demasiadas solicitudes. Espera un momento.");
    expect(await actOnRequest("approve", { requestId: row.id })).toEqual({ success: false, error: "Demasiadas solicitudes. Espera un momento." });
    expect(calls.actOnWorkflow).not.toHaveBeenCalled();
  });

  it("refuses an action the engine does not know, before the engine", async () => {
    expect(await actOnRequest("approve_all", { requestId: row.id })).toEqual({ success: false, error: messages.workflowErrors.invalidInput });
    expect(calls.actOnWorkflow).not.toHaveBeenCalled();
  });
});

describe("actOnRequest answers with the request as it is now, and revalidates no path (D59, PR 7)", () => {
  const detail = {
    id: row.id,
    title: "Cambio de domicilio",
    subjectName: "Gabriela Ruiz",
    initiatorName: "Pedro Sánchez",
    status: "approved",
    role: null,
    createdAt: "2026-11-30T15:00:00Z",
    updatedAt: "2026-11-30T16:30:00Z",
    ccOnly: false,
    log: [{ id: "a1", action: "approve", actorName: "Laura Díaz", delegateName: null, comment: null, createdAt: "2026-11-30T16:30:00Z" }],
    actions: [],
  };

  it("reads the request again with the session's user once the engine saved, in the tenant's zone, and renders nothing again", async () => {
    calls.actOnWorkflow.mockResolvedValue({ success: true, data: { status: "approved" } });
    calls.loadRequest.mockResolvedValue({ data: detail, failure: null });
    const result = await actOnRequest("approve", { requestId: row.id, comment: "Listo" });
    expect(calls.actOnWorkflow).toHaveBeenCalledWith("approve", { requestId: row.id, comment: "Listo" });
    expect(calls.loadRequest).toHaveBeenCalledWith("user-1", row.id);
    expect(result).toEqual({
      success: true,
      data: {
        status: "approved",
        readBack: {
          view: "shown",
          request: expect.objectContaining({ id: row.id, status: "approved", role: null, actions: [], updatedLabel: expect.stringMatching(/30 nov 2026/) }),
        },
      },
    });
    if (!result.success || result.data.readBack.view !== "shown") throw new Error("unreachable");
    expect(result.data.readBack.request.log[0]).toMatchObject({ createdAt: "2026-11-30T16:30:00Z", createdLabel: expect.stringMatching(/30 nov 2026/) });
    expect(calls.revalidatePath).not.toHaveBeenCalled();
    // Its one write token, and no second one for the read.
    expect(calls.limitWrite).toHaveBeenCalledTimes(1);
    expect(calls.limitRead).not.toHaveBeenCalled();
  });

  it("an engine error goes back as is, with nothing read again", async () => {
    calls.actOnWorkflow.mockResolvedValue({ success: false, error: "Esta solicitud no espera una acción tuya. Código: req-9" });
    expect(await actOnRequest("approve", { requestId: row.id })).toEqual({ success: false, error: "Esta solicitud no espera una acción tuya. Código: req-9" });
    expect(calls.loadRequest).not.toHaveBeenCalled();
    expect(calls.revalidatePath).not.toHaveBeenCalled();
  });

  it("a read back that fails never makes the saved action an error: it says so with the request id", async () => {
    calls.actOnWorkflow.mockResolvedValue({ success: true, data: { status: "pending" } });
    const failure = new Error("boom");
    calls.loadRequest.mockResolvedValue({ data: null, failure: { event: "inbox.log", error: failure } });
    expect(await actOnRequest("comment", { requestId: row.id, comment: "Hola" })).toEqual({
      success: true,
      data: { status: "pending", readBack: { view: "failed", viewError: `${messages.inbox.detail.viewStale} Código: req-1` } },
    });
    expect(calls.safeError).toHaveBeenCalledWith("inbox.log", failure, messages.inbox.detail.viewStale);

    calls.loadRequest.mockRejectedValue(failure);
    expect(await actOnRequest("comment", { requestId: row.id, comment: "Hola" })).toMatchObject({
      success: true,
      data: { readBack: { view: "failed", viewError: expect.stringContaining("req-1") } },
    });
    expect(calls.safeError).toHaveBeenCalledWith("inbox.acted_view", failure, messages.inbox.detail.viewStale);
  });

  it("a request RLS no longer shows comes back as hidden, without an error", async () => {
    calls.actOnWorkflow.mockResolvedValue({ success: true, data: { status: "pending" } });
    calls.loadRequest.mockResolvedValue({ data: null, failure: null });
    expect(await actOnRequest("delegate", { requestId: row.id, toUserId: "5f6b6a3e-2c1d-4b5a-9e8f-1a2b3c4d5e6f" })).toEqual({
      success: true,
      data: { status: "pending", readBack: { view: "hidden" } },
    });
  });
});
