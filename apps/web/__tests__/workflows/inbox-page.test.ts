import { beforeEach, describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import type { ReactElement } from "react";
import { messages } from "@/lib/i18n/es-MX";

/**
 * D59 (PR 3), D45: the inbox pages show a failed read as the page's error with
 * the request id, never as "no pending requests"; a request RLS does not show
 * is a 404; a CC sees the state and not the log. The reads themselves are
 * tested against the database (workflow-inbox-reads.test.ts).
 */

const claims = { userId: "auth-1", tenantId: "tenant-1", appRole: "employee", aal: "aal1" };
const inbox = { list: vi.fn(), one: vi.fn() };

vi.mock("@/lib/supabase/claims", () => ({ requireAuth: vi.fn(async () => claims), getClaims: vi.fn(async () => claims) }));
vi.mock("@/lib/auth/current-user", () => ({ getCurrentUser: vi.fn(async () => ({ id: "user-1", tenant_id: "tenant-1", position_id: null })) }));
vi.mock("@/lib/tenant/get-tenant-time-zone", () => ({ getTenantTimeZone: vi.fn(async () => ({ timeZone: "America/Mexico_City" })) }));
vi.mock("@/lib/log/request-context", () => ({ requestContext: async () => ({ requestId: "req-inbox-test" }) }));
vi.mock("@/lib/workflows/inbox", async () => ({
  INBOX_LIMIT: 200,
  loadInbox: (...a: unknown[]) => inbox.list(...a),
  loadRequest: (...a: unknown[]) => inbox.one(...a),
  // The real one: the page hands the client its view, the moments already as text (D42).
  requestView: (await vi.importActual<typeof import("@/lib/workflows/inbox")>("@/lib/workflows/inbox")).requestView,
}));
// PR 7: the request's status, actions and log render on the client from the page's view (ui/request-actions.test.ts).
vi.mock("@/app/(protected)/inbox/[requestId]/request-actions", () => ({
  default: ({ initial }: { initial: unknown }) => `view:${JSON.stringify(initial)}:view`,
}));
vi.mock("next/navigation", () => ({
  redirect: (url: string) => {
    throw new Error(`REDIRECT ${url}`);
  },
  notFound: () => {
    throw new Error("NOT_FOUND");
  },
}));
vi.mock("react", async () => {
  const actual = await vi.importActual<typeof import("react")>("react");
  return { ...actual, cache: (fn: (...a: unknown[]) => unknown) => fn };
});

const { default: InboxPage } = await import("@/app/(protected)/inbox/page");
const { default: RequestPage } = await import("@/app/(protected)/inbox/[requestId]/page");
const t = messages.inbox;
const ID = "4f6b6a3e-2c1d-4b5a-9e8f-1a2b3c4d5e6f";

const html = async (page: Promise<ReactElement>) => renderToStaticMarkup(await page);
/** The view the request's page hands its client body (the mock above prints it). */
const viewOf = (page: string) =>
  JSON.parse(page.slice(page.indexOf("view:") + 5, page.lastIndexOf(":view")).replace(/&quot;/g, '"').replace(/&#x27;/g, "'").replace(/&amp;/g, "&"));
/** The inbox's props without a query string. */
const noFilter = { searchParams: Promise.resolve({}) };
const detail = (overrides: Record<string, unknown> = {}) => ({
  id: ID, title: "Cambio de domicilio", subjectName: "Gabriela Ruiz", initiatorName: "Gabriela Ruiz", status: "pending",
  role: "approver", createdAt: "2026-11-30T15:00:00Z", updatedAt: "2026-11-30T16:30:00Z", ccOnly: false,
  log: [{ id: "a1", action: "submit", actorName: "Gabriela Ruiz", delegateName: null, comment: "Adjunto el comprobante", createdAt: "2026-11-30T15:00:00Z" }],
  actions: ["approve", "send_back", "reject", "delegate", "comment"],
  ...overrides,
});

beforeEach(() => {
  inbox.list.mockReset();
  inbox.one.mockReset();
});

describe("«Mis pendientes» (D59, D45)", () => {
  it("shows a failed read as the page's error with the request id, never as the empty inbox", async () => {
    inbox.list.mockResolvedValue({ data: null, failure: { event: "inbox.requests", error: new Error("boom") } });
    const page = await html(InboxPage(noFilter));
    expect(page).toContain(t.loadError);
    expect(page).toContain("req-inbox-test");
    expect(page).not.toContain(t.none);
  });

  it("says so when nothing is pending, and links each request to its page", async () => {
    inbox.list.mockResolvedValue({ data: { rows: [], truncated: false }, failure: null });
    expect(await html(InboxPage(noFilter))).toContain(t.none);
    inbox.list.mockResolvedValue({
      data: { rows: [{ id: ID, title: "Cambio de domicilio", subjectName: "Gabriela Ruiz", status: "pending", role: "approver", updatedAt: "2026-11-30T15:00:00Z" }], truncated: false },
      failure: null,
    });
    const page = await html(InboxPage(noFilter));
    expect(page).toContain(`href="/inbox/${ID}"`);
    expect(page).toContain(t.roles.approver);
    expect(page).toContain("30 nov 2026");
    expect(page).not.toContain(t.none);
    expect(page).not.toContain(t.truncated(200));
  });

  it("PR 6b: ?type= shows one request type, says so with a way back, and an invalid one matches nothing", async () => {
    const row = (id: string, objectType: string, title: string) => ({
      id, title, subjectName: "Gabriela Ruiz", status: "pending", role: "approver", objectType, updatedAt: "2026-11-30T15:00:00Z",
    });
    const OTHER = "9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d";
    inbox.list.mockResolvedValue({
      data: { rows: [row(ID, "ec_job_information", "Cambio de puesto"), row(OTHER, "e2e_time_off", "Solicitud de ausencia")], truncated: false },
      failure: null,
    });
    const known = await html(InboxPage({ searchParams: Promise.resolve({ type: "ec_job_information" }) }));
    expect(known).toContain(t.filteredByType("Cambios de puesto"));
    // The table's name says the filter too, for whoever moves by tables.
    expect(known).toContain(`aria-label="${t.caption} · ${t.filteredByType("Cambios de puesto")}"`);
    expect(known).toContain(`href="/inbox/${ID}"`);
    expect(known).not.toContain(`href="/inbox/${OTHER}"`);
    expect(known).toContain(`href="/inbox"`);
    // A type without a registry entry is named by its workflow.
    const unknown = await html(InboxPage({ searchParams: Promise.resolve({ type: "e2e_time_off" }) }));
    expect(unknown).toContain(t.filteredByType("Solicitud de ausencia"));
    expect(unknown).toContain(`href="/inbox/${OTHER}"`);
    expect(unknown).not.toContain(`href="/inbox/${ID}"`);
    for (const bad of ["EC JOB", "<script>", "a".repeat(64), ["ec_job_information", "e2e_time_off"]]) {
      const page = await html(InboxPage({ searchParams: Promise.resolve({ type: bad }) }));
      expect(page).toContain(t.typeInvalid);
      expect(page).toContain(t.noneOfType);
      expect(page).not.toContain(`href="/inbox/${ID}"`);
    }
  });

  it("PR 6b: past INBOX_LIMIT, an empty filtered list says none are among the most recent, never that none exist", async () => {
    inbox.list.mockResolvedValue({ data: { rows: [], truncated: true }, failure: null });
    const page = await html(InboxPage({ searchParams: Promise.resolve({ type: "ec_job_information" }) }));
    expect(page).toContain(t.noneOfTypeRecent);
    expect(page).not.toContain(t.noneOfType);
    expect(page).toContain(t.truncated(200));
    // An invalid filter matches nothing whatever the cut: it says so, not «among the most recent».
    const invalid = await html(InboxPage({ searchParams: Promise.resolve({ type: "<script>" }) }));
    expect(invalid).toContain(t.typeInvalid);
    expect(invalid).toContain(t.noneOfType);
    expect(invalid).not.toContain(t.noneOfTypeRecent);
  });

  it("says when it shows only the most recent requests", async () => {
    inbox.list.mockResolvedValue({ data: { rows: [], truncated: true }, failure: null });
    expect(await html(InboxPage(noFilter))).toContain(t.truncated(200));
  });

  it("answers 404 for an id that is not a guid and for a request RLS does not show", async () => {
    await expect(RequestPage({ params: Promise.resolve({ requestId: "no-es-un-id" }) })).rejects.toThrow("NOT_FOUND");
    expect(inbox.one).not.toHaveBeenCalled();
    inbox.one.mockResolvedValue({ data: null, failure: null });
    await expect(RequestPage({ params: Promise.resolve({ requestId: ID }) })).rejects.toThrow("NOT_FOUND");
  });

  it("shows a request's error with the request id, its log, and its actions", async () => {
    inbox.one.mockResolvedValue({ data: null, failure: { event: "inbox.log", error: new Error("boom") } });
    const failed = await html(RequestPage({ params: Promise.resolve({ requestId: ID }) }));
    expect(failed).toContain("req-inbox-test");
    expect(failed).not.toContain(t.detail.logEmpty);

    inbox.one.mockResolvedValue({ data: detail(), failure: null });
    const page = await html(RequestPage({ params: Promise.resolve({ requestId: ID }) }));
    const view = viewOf(page);
    expect(view.log[0].comment).toBe("Adjunto el comprobante");
    expect(view.actions).toEqual(["approve", "send_back", "reject", "delegate", "comment"]);
    expect(view.role).toBe("approver");
    // D42: the moments go out as text in the tenant's zone, with the instant kept for <time dateTime>.
    expect(view.startedLabel).toMatch(/30 nov 2026/);
    expect(view.updatedLabel).toMatch(/30 nov 2026/);
    expect(view.log[0]).toMatchObject({ createdAt: "2026-11-30T15:00:00Z", createdLabel: expect.stringMatching(/30 nov 2026/) });
  });

  it("shows a CC the state and not the log, and gives the actions' section no action", async () => {
    inbox.one.mockResolvedValue({ data: detail({ ccOnly: true, log: [], actions: [] }), failure: null });
    const page = await html(RequestPage({ params: Promise.resolve({ requestId: ID }) }));
    const view = viewOf(page);
    // The client shows the CC note and an empty actions' section from this (ui/request-actions.test.ts).
    expect(view).toMatchObject({ ccOnly: true, log: [], actions: [] });
  });
});
