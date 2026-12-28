import { createHash } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { NOTIFICATION_CHANNELS, NOTIFICATION_EVENTS } from "@scaliahr/email/notification-events";
import { messages } from "@/lib/i18n/es-MX";
import { ADMIN_TOOL_IDS } from "@/lib/admin-center/tools";
import { DEFAULT_DISPLAY_PREFERENCES, DENSITIES, FONT_SIZES, REDUCE_MODES, type DisplayPreferences } from "@/lib/preferences/display";
import { CONTRAST_MODES, THEME_MODES } from "@/lib/theme/tokens";

/**
 * D10 (ARCO of the preferences): the file of an «acceso» request, and the
 * action that delivers it when something is not as it should be. What the
 * database gives and refuses, and the audit entry it keeps, are in
 * integration/arco-preferences.test.ts.
 */

const REQUEST = { id: "a0000000-0000-4000-8000-000000000099", subject_id: "e0000000-0000-0000-0000-000000000011", request_type: "acceso", status: "pending" };
const read = vi.fn();
const rpc = vi.fn();
const writeAuditLog = vi.fn();
const safeError = vi.fn(async (...args: unknown[]) => `Error de ${String(args[0])}`);
vi.mock("@/lib/rate-limit", () => ({ limitWrite: vi.fn(async () => null) }));
vi.mock("@/lib/supabase/server", () => ({
  createClient: vi.fn(async () => ({ rpc, from: () => ({ select: () => ({ eq: () => ({ maybeSingle: read }) }) }) })),
}));
vi.mock("@/lib/supabase/claims", () => ({ getClaims: vi.fn(async () => ({ userId: "auth-1", tenantId: "a0000000-0000-0000-0000-000000000001", aal: "aal2" })) }));
vi.mock("@/lib/auth/current-user", () => ({ currentUserOrError: vi.fn(async () => ({ user: { id: "e0000000-0000-0000-0000-000000000004" }, error: null })) }));
vi.mock("@/lib/authz/can", () => ({ can: vi.fn(async () => ({ allowed: true })) }));
vi.mock("@/lib/audit/log", () => ({ writeAuditLog: (...args: unknown[]) => writeAuditLog(...args) }));
vi.mock("@/lib/log/request-context", () => ({ requestContext: vi.fn(async () => ({ requestId: "req-1" })) }));
vi.mock("@/lib/tenant/get-tenant-time-zone", () => ({ getTenantTimeZone: vi.fn(async () => ({ timeZone: "America/Mexico_City" })) }));
vi.mock("@/lib/errors/safe-error", () => ({ safeError: (...args: unknown[]) => safeError(...args) }));

import { arcoExportFile } from "@/lib/arco/export";
import { exportUserData, processArcoRequest } from "@/app/(protected)/admin-center/arco/actions";

const SECTIONS = {
  user: { id: REQUEST.subject_id, first_name: "Ana", is_anonymized: false },
  job_information: [{ start_date: "2026-01-01", job_title: "Analista" }],
  compensation: [],
  personal_information: [{ start_date: "2026-01-01", gender: "F" }],
  exported_at: "2026-12-28 05:00:00+00",
};
const NOTHING = { display: null, notifications: [], favorite_tools: [] };
type Preferences = { display: Record<string, string> | null; notifications: unknown[]; favorite_tools: unknown[] };

const file = (preferences: Partial<Preferences> = {}, timeZone = "America/Mexico_City") =>
  JSON.parse(arcoExportFile({ ...SECTIONS, preferences: { ...NOTHING, ...preferences } }, timeZone).json);
const display = (changes: Record<string, string>) => file({ display: { ...DEFAULT_DISPLAY_PREFERENCES, ...changes } }).preferencias.apariencia;

describe("the file: «preferencias» with the texts of the screens", () => {
  it("leaves the other sections as they came, and hashes exactly what is delivered", () => {
    const { json, hash } = arcoExportFile({ ...SECTIONS, preferences: NOTHING }, "America/Mexico_City");
    const { preferencias, ...rest } = JSON.parse(json);
    expect(rest).toEqual(SECTIONS);
    expect(preferencias).toBeDefined();
    expect(json).toBe(JSON.stringify(JSON.parse(json), null, 2));
    expect(hash).toBe(createHash("sha256").update(json).digest("hex"));
  });

  it("«Sin elegir» for whoever never chose, and for whoever went back to the defaults", () => {
    const never = { apariencia: "Sin elegir", avisos: "Sin elegir", herramientas_favoritas: "Sin elegir" };
    expect(file().preferencias).toEqual(never);
    expect(file({ display: { ...DEFAULT_DISPLAY_PREFERENCES } }).preferencias).toEqual(never);
  });

  const VALUES: Record<keyof DisplayPreferences, readonly string[]> = {
    theme: THEME_MODES, contrast: CONTRAST_MODES, fontSize: FONT_SIZES, density: DENSITIES, motion: REDUCE_MODES, transparency: REDUCE_MODES,
  };
  it.each(Object.entries(VALUES) as [keyof DisplayPreferences, readonly string[]][])("«Apariencia», %s: each value but the default has its text, alone", (field, values) => {
    const { legend, options } = messages.appearance.fields[field];
    const chosen = values.filter((value) => value !== DEFAULT_DISPLAY_PREFERENCES[field]);
    expect(chosen).toHaveLength(values.length - 1);
    for (const value of chosen) {
      const text = (options as Record<string, string>)[value];
      expect(text).toEqual(expect.any(String));
      expect(display({ [field]: value })).toEqual({ [legend]: text });
    }
  });

  it("each notice on each channel, on and off", () => {
    const { events, channels, options } = messages.notifications;
    const all = NOTIFICATION_EVENTS.flatMap((event_type) => NOTIFICATION_CHANNELS.flatMap((channel) => [true, false].map((enabled) => ({ event_type, channel, enabled }))));
    expect(file({ notifications: all }).preferencias.avisos).toEqual(
      all.map((n) => ({ aviso: events[n.event_type].name, canal: channels[n.channel], elección: n.enabled ? options.on : options.off })),
    );
  });

  it("each favorite tool, with the day it was marked and the day it was unmarked in the company's zone", () => {
    // 03:00 UTC is still the day before in Mexico City.
    const rows = ADMIN_TOOL_IDS.map((tool_id) => ({ tool_id, created_at: "2026-12-02T03:00:00+00:00", deleted_at: null as string | null }));
    rows[0]!.deleted_at = "2026-12-06T03:00:00+00:00";
    expect(file({ favorite_tools: rows }).preferencias.herramientas_favoritas).toEqual(
      ADMIN_TOOL_IDS.map((id, i) => ({ herramienta: messages.adminCenter.tools[id].name, marcada: "1 dic 2026", quitada: i === 0 ? "5 dic 2026" : null })),
    );
    expect(file({ favorite_tools: rows }, "UTC").preferencias.herramientas_favoritas[0]).toMatchObject({ marcada: "2 dic 2026", quitada: "6 dic 2026" });
  });

  it("a code without a name goes as it is and does not stop the delivery", () => {
    // «constructor» is a key every object has: it is not a name.
    for (const code of ["sepia", "constructor"]) {
      expect(display({ theme: code })).toEqual({ "Claro u oscuro": code });
      const { avisos, herramientas_favoritas } = file({
        notifications: [{ event_type: code, channel: code, enabled: true }],
        favorite_tools: [{ tool_id: code, created_at: "2026-12-01T18:00:00+00:00", deleted_at: null }],
      }).preferencias;
      expect(avisos).toEqual([{ aviso: code, canal: code, elección: "Activado" }]);
      expect(herramientas_favoritas).toEqual([{ herramienta: code, marcada: "1 dic 2026", quitada: null }]);
    }
  });

  it("is an error, never an incomplete file, when a section or a part of «preferencias» is missing", () => {
    expect(() => arcoExportFile(SECTIONS, "America/Mexico_City")).toThrow();
    expect(() => arcoExportFile(null, "America/Mexico_City")).toThrow();
    for (const section of Object.keys(SECTIONS)) {
      expect(() => arcoExportFile({ ...SECTIONS, preferences: NOTHING, [section]: undefined }, "America/Mexico_City")).toThrow();
    }
    for (const part of ["display", "notifications", "favorite_tools"]) {
      expect(() => file({ [part]: undefined })).toThrow();
    }
    for (const field of Object.keys(DEFAULT_DISPLAY_PREFERENCES)) {
      expect(() => file({ display: { ...DEFAULT_DISPLAY_PREFERENCES, [field]: undefined as unknown as string } })).toThrow();
    }
  });
});

describe("the actions deliver a whole, recorded file or an error", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    read.mockResolvedValue({ data: REQUEST, error: null });
    rpc.mockResolvedValue({ data: { ...SECTIONS, preferences: NOTHING }, error: null });
    writeAuditLog.mockResolvedValue("log-1");
  });

  it.each(["pending", "in_progress"])("records the download of a %s request with the ids and the hash, and nothing the file says", async (status) => {
    read.mockResolvedValue({ data: { ...REQUEST, status }, error: null });
    const result = await exportUserData(REQUEST.id);
    if (!result.success) throw new Error(result.error);
    expect(rpc).toHaveBeenCalledExactlyOnceWith("export_user_data", { p_user_id: REQUEST.subject_id });
    expect(writeAuditLog).toHaveBeenCalledExactlyOnceWith({
      tenantId: "a0000000-0000-0000-0000-000000000001",
      actorId: "e0000000-0000-0000-0000-000000000004",
      action: "arco.data_exported",
      entity: "users",
      entityId: REQUEST.subject_id,
      diff: { exportHash: result.data.hash, requestId: REQUEST.id, httpRequestId: "req-1" },
    });
  });

  it("asks for no data without an open «acceso» request", async () => {
    const failure = new Error("read failed");
    for (const [answer, error] of [
      [{ data: null, error: null }, "Solicitud no encontrada"],
      [{ data: null, error: failure }, "Error de arco.export_read"],
      [{ data: { ...REQUEST, request_type: "cancelacion" }, error: null }, messages.arco.exportNeedsRequest],
      [{ data: { ...REQUEST, status: "completed" }, error: null }, messages.arco.exportNeedsRequest],
      [{ data: { ...REQUEST, status: "rejected" }, error: null }, messages.arco.exportNeedsRequest],
    ] as const) {
      read.mockResolvedValue(answer);
      expect(await exportUserData(REQUEST.id)).toEqual({ success: false, error });
    }
    expect(await exportUserData("no-es-un-id")).toEqual({ success: false, error: "ID inválido" });
    expect(rpc).not.toHaveBeenCalled();
    expect(writeAuditLog).not.toHaveBeenCalled();
  });

  it("without «preferences» (the database of before this change) there is no file, no entry and no approval", async () => {
    rpc.mockResolvedValue({ data: SECTIONS, error: null });
    expect(await exportUserData(REQUEST.id)).toEqual({ success: false, error: "Error de arco.exportUserData" });
    expect(await processArcoRequest({ requestId: REQUEST.id, action: "approve" })).toEqual({ success: false, error: "Error de arco.processArcoRequest" });
    // The approval asks for the data of the request's person too.
    expect(rpc.mock.calls).toEqual(Array(2).fill(["export_user_data", { p_user_id: REQUEST.subject_id }]));
    expect(writeAuditLog).not.toHaveBeenCalled();
  });

  it("a download that could not be recorded is not delivered", async () => {
    writeAuditLog.mockResolvedValue(null);
    expect(await exportUserData(REQUEST.id)).toEqual({ success: false, error: "Error de arco.export_not_logged" });
  });
});
