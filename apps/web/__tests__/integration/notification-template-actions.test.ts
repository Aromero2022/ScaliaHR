import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import pg from "pg";
import type { SupabaseClient } from "@supabase/supabase-js";
import { PLATFORM_TEMPLATES } from "@scaliahr/email/notification-templates";
import { integrationEnv } from "./helpers/env";
import { TestWorld, type TestTenant, type TestUser } from "./helpers/world";

/**
 * D66 (Phase 11, PR 5g): the notice editor's Server Actions against the local
 * database, each with the person's own session. A draft's write runs as
 * prisma_app under the session's claims and AAL2; RLS asks
 * admin.manage_notifications (edit), and the draft and its audit entry (old
 * and new text) are written in one transaction; publishing and going back to
 * the platform's text are the database's functions, which write their own.
 * Refused: a session without AAL2, a person without the key or with view
 * only (who still previews), another tenant's draft, a stale draft or
 * published version, and a text that breaks the rules (named by its field).
 * The preview fills the text on the server with sample data and the
 * platform's own link, and writes nothing.
 */

const env = integrationEnv();
process.env.DATABASE_URL = env.prismaAppDbUrl;
process.env.APP_BASE_URL = "http://localhost:3000";

const session: { client: SupabaseClient | null } = { client: null };
const mockGetClaims = vi.fn();
vi.mock("@/lib/supabase/claims", () => ({ getClaims: (...args: unknown[]) => mockGetClaims(...args) }));
vi.mock("@/lib/supabase/server", () => ({ createClient: async () => session.client }));
vi.mock("@/lib/log/request-context", () => ({ requestContext: async () => ({ requestId: "req-notice-texts" }) }));
vi.mock("next/headers", () => ({ headers: async () => new Headers({ "user-agent": "vitest-notice-texts", "x-forwarded-for": "203.0.113.79" }) }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn(), revalidateTag: vi.fn(), unstable_cache: (fn: (...a: unknown[]) => unknown) => fn }));
vi.mock("react", async () => {
  const actual = await vi.importActual<typeof import("react")>("react");
  return { ...actual, cache: (fn: (...a: unknown[]) => unknown) => fn };
});

const actions = await import("@/app/(protected)/admin-center/notifications/actions");
const { loadTemplateOverview, loadEmailLocale } = await import("@/lib/notifications/templates-read");
const { messages } = await import("@/lib/i18n/es-MX");
const { prisma } = await import("@/lib/db/tenant-client");

const t = messages.notificationTemplates;
const ed = t.editor;
const e = t.errors;
const withId = (text: string) => `${text} Código: req-notice-texts`;

const db = new pg.Client({ connectionString: env.dbUrl });
await db.connect();
const world = new TestWorld(env, db);

let a: TestTenant;
let b: TestTenant;
/** admin.manage_notifications (edit), in tenant a and in tenant b. */
let editorA: TestUser;
let editorB: TestUser;
/** admin.manage_notifications (view) only, in tenant a. */
let viewer: TestUser;
/** admin.manage_object_config (edit) and no admin.manage_notifications, in tenant a. */
let noKey: TestUser;

function signIn(tenant: TestTenant, user: TestUser, aal: "aal1" | "aal2" = "aal2") {
  session.client = user.client;
  mockGetClaims.mockResolvedValue({ userId: user.authId, email: user.email, tenantId: tenant.id, appRole: null, aal });
}

interface Row {
  id: string;
  version: number;
  status: string;
  subject: string;
  body: string;
  deleted_at: string | null;
}

async function rows(tenantId: string, event: string, locale: string): Promise<Row[]> {
  return (
    await db.query<Row>(
      `SELECT id::text, version, status, subject, body, deleted_at::text FROM public.notification_templates
        WHERE tenant_id = $1 AND event_type = $2 AND locale = $3 ORDER BY version`,
      [tenantId, event, locale],
    )
  ).rows;
}

async function audits(tenantId: string): Promise<{ action: string; entity: string; entity_id: string; user_id: string | null; diff: Record<string, unknown> }[]> {
  return (
    await db.query(
      `SELECT action, entity, entity_id, user_id, diff FROM public.audit_logs
        WHERE tenant_id = $1 AND action LIKE 'NOTIFICATION_TEMPLATE_%' ORDER BY created_at, id`,
      [tenantId],
    )
  ).rows;
}

type Result = Awaited<ReturnType<typeof actions.saveTemplateDraftAction>>;
type Editor = Extract<Result, { success: true }>["data"]["editor"];

function editorOf(result: Result): Editor {
  if (!result.success) throw new Error(result.error);
  return result.data.editor;
}

const pair = { event: "workflow.approved", locale: "es-MX" } as const;

beforeAll(async () => {
  a = await world.createTenant();
  b = await world.createTenant();
  for (const tenant of [a, b]) {
    await db.query(
      `INSERT INTO public.tenant_rate_limits (tenant_id, action, max_tokens, window_seconds)
       VALUES ($1, 'write', 600, 60), ($1, 'api', 600, 60)
       ON CONFLICT (tenant_id, action) DO UPDATE SET max_tokens = 600, window_seconds = 60`,
      [tenant.id],
    );
  }
  const role = async (tenant: TestTenant, grants: [string, "view" | "edit"][]) => world.createCustomRole(tenant.id, grants, "self");
  editorA = await world.addMember(a.id, "employee");
  await world.grantRoleTo(a.id, await role(a, [["admin_center.access", "view"], ["admin.manage_notifications", "edit"]]), editorA.userId);
  editorB = await world.addMember(b.id, "employee");
  await world.grantRoleTo(b.id, await role(b, [["admin_center.access", "view"], ["admin.manage_notifications", "edit"]]), editorB.userId);
  viewer = await world.addMember(a.id, "employee");
  await world.grantRoleTo(a.id, await role(a, [["admin_center.access", "view"], ["admin.manage_notifications", "view"]]), viewer.userId);
  noKey = await world.addMember(a.id, "employee");
  await world.grantRoleTo(a.id, await role(a, [["admin_center.access", "view"], ["admin.manage_object_config", "edit"]]), noKey.userId);
}, 180_000);

afterAll(async () => {
  try {
    await world.cleanup();
  } finally {
    await Promise.all([db.end(), prisma.$disconnect()]);
  }
});

describe("a notice's text from draft to publication and back (D66, PR 5g)", () => {
  it("saves, publishes, starts the next draft from the published text, discards it and goes back to the platform's, each with its audit entry", async () => {
    signIn(a, editorA);
    const created = await actions.saveTemplateDraftAction({ ...pair, subject: "Aprobada en {{empresa}}", body: "Hola,\r\nrevisa {{liga}}", draft: null });
    const first = editorOf(created).draft!;
    expect(created).toMatchObject({ success: true, data: { message: ed.created(first.version) } });
    expect(first).toMatchObject({ subject: "Aprobada en {{empresa}}", body: "Hola,\nrevisa {{liga}}" });
    expect(editorOf(created).published).toBeNull();
    // A second draft of the pair is refused: another administrator started one first.
    expect(await actions.saveTemplateDraftAction({ ...pair, subject: "Otra", body: "Otra", draft: null })).toEqual({
      success: false,
      error: withId(e.draftExists),
    });

    // The same text again writes nothing and no entry.
    const same = await actions.saveTemplateDraftAction({ ...pair, subject: first.subject, body: first.body, draft: { id: first.id, updatedAt: first.updatedAt } });
    expect(same).toMatchObject({ success: true, data: { message: ed.unchanged } });
    const saved = await actions.saveTemplateDraftAction({
      ...pair,
      subject: "Aprobada: {{workflow}}",
      body: "Hola,\nrevisa {{liga}}",
      draft: { id: first.id, updatedAt: first.updatedAt },
    });
    expect(saved).toMatchObject({ success: true, data: { message: ed.saved } });
    const second = editorOf(saved).draft!;
    expect(second.updatedAt).not.toBe(first.updatedAt);
    // What the screen showed before the save is stale now.
    const stale = { ...pair, id: first.id, updatedAt: first.updatedAt };
    expect(await actions.saveTemplateDraftAction({ ...pair, subject: "X", body: "Y", draft: { id: first.id, updatedAt: first.updatedAt } })).toEqual({
      success: false,
      error: withId(e.draftChanged),
    });
    expect(await actions.publishTemplateDraftAction(stale)).toEqual({ success: false, error: withId(e.draftChanged) });

    const published = await actions.publishTemplateDraftAction({ ...pair, id: second.id, updatedAt: second.updatedAt });
    expect(published).toMatchObject({ success: true, data: { message: ed.published(second.version) } });
    expect(editorOf(published).draft).toBeNull();
    expect(editorOf(published).published).toMatchObject({ id: second.id, subject: "Aprobada: {{workflow}}" });

    // The next draft's entry names the published text as the old one.
    const next = editorOf(await actions.saveTemplateDraftAction({ ...pair, subject: "Lista: {{workflow}}", body: "Abre {{liga}}", draft: null })).draft!;
    const discarded = await actions.discardTemplateDraftAction({ ...pair, id: next.id, updatedAt: next.updatedAt });
    expect(discarded).toMatchObject({ success: true, data: { message: ed.discarded } });
    expect(editorOf(discarded)).toMatchObject({ draft: null, published: { id: second.id } });
    // Discarded is gone: neither published nor discarded again.
    expect(await actions.discardTemplateDraftAction({ ...pair, id: next.id, updatedAt: next.updatedAt })).toEqual({ success: false, error: withId(e.notDraft) });

    // Back to the platform's text: only the published version the screen showed.
    expect(await actions.resetTemplateAction({ ...pair, publishedId: next.id })).toEqual({ success: false, error: withId(e.publishedChanged) });
    const reset = await actions.resetTemplateAction({ ...pair, publishedId: second.id });
    expect(reset).toMatchObject({ success: true, data: { message: ed.resetDone(second.version) } });
    expect(editorOf(reset)).toMatchObject({ published: null, draft: null });
    expect(await actions.resetTemplateAction({ ...pair, publishedId: second.id })).toEqual({ success: false, error: withId(e.notPublished) });

    expect((await rows(a.id, pair.event, pair.locale)).map((r) => [r.version, r.status, r.deleted_at !== null])).toEqual([
      [first.version, "retired", false],
      [next.version, "draft", true],
    ]);
    const entries = await audits(a.id);
    expect(entries.map((entry) => entry.action)).toEqual([
      "NOTIFICATION_TEMPLATE_DRAFT_CREATED",
      "NOTIFICATION_TEMPLATE_DRAFT_UPDATED",
      "NOTIFICATION_TEMPLATE_PUBLISHED",
      "NOTIFICATION_TEMPLATE_DRAFT_CREATED",
      "NOTIFICATION_TEMPLATE_DRAFT_DISCARDED",
      "NOTIFICATION_TEMPLATE_RESET",
    ]);
    for (const entry of entries) {
      expect(entry).toMatchObject({ entity: "notification_template", user_id: editorA.userId });
      expect(entry.diff).toMatchObject({ event: pair.event, locale: pair.locale });
    }
    expect(entries[0].diff).toMatchObject({ version: first.version, subject: [null, "Aprobada en {{empresa}}"], body: [null, "Hola,\nrevisa {{liga}}"] });
    expect(entries[1].diff).toMatchObject({ subject: ["Aprobada en {{empresa}}", "Aprobada: {{workflow}}"], body: ["Hola,\nrevisa {{liga}}", "Hola,\nrevisa {{liga}}"] });
    expect(entries[2].diff).toMatchObject({ version: first.version, subject: [null, "Aprobada: {{workflow}}"] });
    expect(entries[3].diff).toMatchObject({ version: next.version, subject: ["Aprobada: {{workflow}}", "Lista: {{workflow}}"] });
    expect(entries[4].diff).toMatchObject({ version: next.version, subject: ["Lista: {{workflow}}", null], body: ["Abre {{liga}}", null] });
    expect(entries[5].diff).toMatchObject({ retired_version: first.version, subject: ["Aprobada: {{workflow}}", null] });
    expect(entries[4].entity_id).toBe(next.id);
  });

  it("keeps a live draft when going back to the platform's text", async () => {
    signIn(a, editorA);
    const p = { event: "workflow.rejected", locale: "en-US" } as const;
    const draft = editorOf(await actions.saveTemplateDraftAction({ ...p, subject: "Rejected", body: "See {{liga}}", draft: null })).draft!;
    const published = editorOf(await actions.publishTemplateDraftAction({ ...p, id: draft.id, updatedAt: draft.updatedAt })).published!;
    const live = editorOf(await actions.saveTemplateDraftAction({ ...p, subject: "Rejected again", body: "See {{liga}}", draft: null })).draft!;
    const reset = await actions.resetTemplateAction({ ...p, publishedId: published.id });
    expect(editorOf(reset)).toMatchObject({ published: null, draft: { id: live.id, subject: "Rejected again" } });
  });

  it("refuses a text that breaks the rules, names its field, and writes nothing", async () => {
    signIn(a, editorA);
    const p = { event: "workflow.cancelled", locale: "es-MX" } as const;
    const cases: [Record<string, unknown>, { error: string; field?: string }][] = [
      [{ subject: "Hola {{nombre}}", body: "Cuerpo" }, { error: t.errors.rules.subject.unknown_placeholder("{{nombre}}"), field: "subject" }],
      [{ subject: "Hola", body: "<a href=x>{{liga}}</a>" }, { error: t.errors.rules.body.forbidden_char, field: "body" }],
      [{ subject: "Hola", body: "  \n " }, { error: t.errors.rules.body.empty, field: "body" }],
      [{ subject: "Hola", body: "a".repeat(2001) }, { error: t.errors.rules.body.too_long, field: "body" }],
      [{ subject: "Visita www.example.test", body: "Cuerpo" }, { error: t.errors.rules.subject.link, field: "subject" }],
      [{ subject: "Hola", body: "Escribe a rh@acme.mx" }, { error: t.errors.rules.body.link, field: "body" }],
      [{ subject: "Aviso \u202Eetneserp", body: "Cuerpo" }, { error: t.errors.rules.subject.forbidden_char, field: "subject" }],
      [{ subject: "Hola", body: "Cuerpo", event: "workflow.deleted" }, { error: e.invalidInput }],
      [{ subject: "Hola", body: "Cuerpo", tenantId: b.id }, { error: e.invalidInput }],
    ];
    for (const [input, refusal] of cases) {
      expect(await actions.saveTemplateDraftAction({ ...p, draft: null, ...input }), JSON.stringify(input)).toEqual({ success: false, ...refusal });
      expect(await actions.previewTemplateAction({ ...p, ...input }), JSON.stringify(input)).toEqual({ success: false, ...refusal });
    }
    expect(await rows(a.id, p.event, p.locale)).toEqual([]);
  });
});

describe("a draft and its audit entry are one write (D66, PR 5g)", () => {
  it("when its audit entry cannot be written, a draft is neither created, changed nor discarded", async () => {
    signIn(a, editorA);
    const p = { event: "workflow.contributor", locale: "en-US" } as const;
    const draft = editorOf(await actions.saveTemplateDraftAction({ ...p, subject: "Your input", body: "Open {{liga}}", draft: null })).draft!;
    const before = await rows(a.id, p.event, p.locale);
    const entries = (await audits(a.id)).length;
    // A test trigger refuses this tenant's draft entries; dropped in finally (the files run one at a time).
    await db.query(`CREATE FUNCTION public.test_refuse_notice_audit() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN IF NEW.action LIKE 'NOTIFICATION_TEMPLATE_DRAFT_%' AND NEW.tenant_id = '${a.id}'::uuid THEN RAISE EXCEPTION 'test: audit refused'; END IF; RETURN NEW; END $$`);
    await db.query(`CREATE TRIGGER test_refuse_notice_audit BEFORE INSERT ON public.audit_logs
      FOR EACH ROW EXECUTE FUNCTION public.test_refuse_notice_audit()`);
    try {
      const ref = { id: draft.id, updatedAt: draft.updatedAt };
      for (const result of [
        await actions.saveTemplateDraftAction({ event: p.event, locale: "es-MX", subject: "Tu opinión", body: "Abre {{liga}}", draft: null }),
        await actions.saveTemplateDraftAction({ ...p, subject: "Your input, please", body: "Open {{liga}}", draft: ref }),
        await actions.discardTemplateDraftAction({ ...p, ...ref }),
      ]) {
        expect(result).toEqual({ success: false, error: withId(e.saveError) });
      }
    } finally {
      await db.query("DROP TRIGGER IF EXISTS test_refuse_notice_audit ON public.audit_logs");
      await db.query("DROP FUNCTION IF EXISTS public.test_refuse_notice_audit()");
    }
    expect(await rows(a.id, p.event, p.locale)).toEqual(before);
    expect(await rows(a.id, p.event, "es-MX")).toEqual([]);
    expect(await audits(a.id)).toHaveLength(entries);
  });

  it("the write bucket: the tenant's limit refuses the next write and the preview with the wait, and nothing is written", async () => {
    const limited = await world.createTenant();
    const role = await world.createCustomRole(limited.id, [["admin_center.access", "view"], ["admin.manage_notifications", "edit"]], "self");
    const editor = await world.addMember(limited.id, "employee");
    await world.grantRoleTo(limited.id, role, editor.userId);
    await db.query(
      `INSERT INTO public.tenant_rate_limits (tenant_id, action, max_tokens, window_seconds) VALUES ($1, 'write', 1, 3600)
       ON CONFLICT (tenant_id, action) DO UPDATE SET max_tokens = 1, window_seconds = 3600`,
      [limited.id],
    );
    signIn(limited, editor);
    const p = { event: "workflow.assigned", locale: "es-MX" } as const;
    const draft = editorOf(await actions.saveTemplateDraftAction({ ...p, subject: "Por aprobar", body: "Abre {{liga}}", draft: null })).draft!;
    const ref = { ...p, id: draft.id, updatedAt: draft.updatedAt };
    const refused = [
      await actions.saveTemplateDraftAction({ ...p, subject: "Otra", body: "Otra", draft: { id: draft.id, updatedAt: draft.updatedAt } }),
      await actions.publishTemplateDraftAction(ref),
      await actions.discardTemplateDraftAction(ref),
      await actions.resetTemplateAction({ ...p, publishedId: draft.id }),
      await actions.previewTemplateAction({ ...p, subject: "Hola", body: "Hola" }),
    ];
    for (const result of refused) {
      expect(result.success).toBe(false);
      if (!result.success) expect(result.error).toMatch(/^Demasiados intentos\. Intenta de nuevo en \d+ (segundos|minutos)\.$/);
    }
    expect((await rows(limited.id, p.event, p.locale)).map((r) => [r.id, r.status, r.subject, r.deleted_at])).toEqual([[draft.id, "draft", "Por aprobar", null]]);
  });
});

describe("who may change the texts (D66, PR 5g)", () => {
  it("view reads and previews; without AAL2, the key or its edit level nothing is written", async () => {
    signIn(a, editorA);
    const p = { event: "workflow.commented", locale: "es-MX" } as const;
    const draft = editorOf(await actions.saveTemplateDraftAction({ ...p, subject: "Comentario", body: "Abre {{liga}}", draft: null })).draft!;
    const ref = { ...p, id: draft.id, updatedAt: draft.updatedAt };
    const published = editorOf(await actions.publishTemplateDraftAction(ref)).published!;
    const live = editorOf(await actions.saveTemplateDraftAction({ ...p, subject: "Borrador", body: "Abre {{liga}}", draft: null })).draft!;
    const liveRef = { ...p, id: live.id, updatedAt: live.updatedAt };
    const before = await rows(a.id, p.event, p.locale);
    const entries = (await audits(a.id)).length;

    const writes = () => [
      actions.saveTemplateDraftAction({ ...p, subject: "Cambio", body: "Cambio", draft: { id: live.id, updatedAt: live.updatedAt } }),
      actions.saveTemplateDraftAction({ event: "workflow.cc", locale: "en-US", subject: "New", body: "New", draft: null }),
      actions.publishTemplateDraftAction(liveRef),
      actions.discardTemplateDraftAction(liveRef),
      actions.resetTemplateAction({ ...p, publishedId: published.id }),
    ];
    for (const [user, aal, error] of [
      [viewer, "aal2", e.noPermission],
      [noKey, "aal2", e.noPermission],
      [editorA, "aal1", e.needsMfa],
    ] as const) {
      signIn(a, user, aal);
      for (const result of await Promise.all(writes())) expect(result).toEqual({ success: false, error });
    }
    expect(await rows(a.id, p.event, p.locale)).toEqual(before);
    expect(await rows(a.id, "workflow.cc", "en-US")).toEqual([]);
    expect(await audits(a.id)).toHaveLength(entries);

    // View previews and reads the drafts; no key reads nothing, and previews nothing.
    signIn(a, viewer);
    expect(await actions.previewTemplateAction({ ...p, subject: "Hola", body: "Hola" })).toMatchObject({ success: true });
    expect((await loadTemplateOverview()).byEvent[p.event][p.locale]).toEqual({ published: published.version, draft: live.version });
    signIn(a, noKey);
    expect(await actions.previewTemplateAction({ ...p, subject: "Hola", body: "Hola" })).toEqual({ success: false, error: e.noPermissionToView });
    expect((await loadTemplateOverview()).byEvent[p.event][p.locale]).toEqual({ published: null, draft: null });
    signIn(a, viewer, "aal1");
    expect(await actions.previewTemplateAction({ ...p, subject: "Hola", body: "Hola" })).toEqual({ success: false, error: e.needsMfa });
  });

  it("another tenant's editor neither sees nor touches tenant a's texts", async () => {
    signIn(a, editorA);
    const p = { event: "workflow.sent_back", locale: "es-MX" } as const;
    const draft = editorOf(await actions.saveTemplateDraftAction({ ...p, subject: "Devuelta", body: "Abre {{liga}}", draft: null })).draft!;
    const ref = { ...p, id: draft.id, updatedAt: draft.updatedAt };

    signIn(b, editorB);
    expect((await loadTemplateOverview()).byEvent[p.event][p.locale]).toEqual({ published: null, draft: null });
    expect(await actions.publishTemplateDraftAction(ref)).toEqual({ success: false, error: withId(e.notDraft) });
    expect(await actions.discardTemplateDraftAction(ref)).toEqual({ success: false, error: withId(e.notDraft) });
    expect(await actions.saveTemplateDraftAction({ ...p, subject: "B", body: "B", draft: { id: draft.id, updatedAt: draft.updatedAt } })).toEqual({
      success: false,
      error: withId(e.notDraft),
    });
    // b's own draft of the same pair is b's: a's does not block it.
    const own = await actions.saveTemplateDraftAction({ ...p, subject: "De b", body: "Abre {{liga}}", draft: null });
    expect(editorOf(own).draft).toMatchObject({ subject: "De b" });
    expect((await rows(a.id, p.event, p.locale)).map((r) => [r.subject, r.status, r.deleted_at])).toEqual([["Devuelta", "draft", null]]);
  });
});

describe("the preview (D66, PR 5g)", () => {
  it("fills the text as the worker does, with sample data and the platform's link to the company's subdomain, and writes nothing", async () => {
    signIn(a, editorA);
    const entries = (await audits(a.id)).length;
    const { rows: tenant } = await db.query<{ name: string; slug: string }>("SELECT name, slug FROM public.tenants WHERE id = $1", [a.id]);
    const preview = await actions.previewTemplateAction({
      event: "workflow.assigned",
      locale: "es-MX",
      subject: "{{workflow}} en\n{{empresa}}",
      body: "Hola,\n\n{{workflow}} espera tu aprobación: {{liga}}",
    });
    const link = `http://${tenant[0].slug}.localhost:3000/inbox/00000000-0000-4000-8000-000000000000`;
    expect(preview).toEqual({
      success: true,
      data: { title: `Alta de puesto en ${tenant[0].name}`, body: `Hola,\n\nAlta de puesto espera tu aprobación: ${link}` },
    });
    const english = await actions.previewTemplateAction({ event: "workflow.assigned", locale: "en-US", ...PLATFORM_TEMPLATES["en-US"]["workflow.assigned"] });
    expect(english).toEqual({ success: true, data: { title: PLATFORM_TEMPLATES["en-US"]["workflow.assigned"].subject, body: PLATFORM_TEMPLATES["en-US"]["workflow.assigned"].body } });
    expect(await rows(a.id, "workflow.assigned", "es-MX")).toEqual([]);
    expect(await audits(a.id)).toHaveLength(entries);
  });

  it("reads the language the worker writes in, through tenant_email_locale()", async () => {
    signIn(a, editorA);
    expect(["es-MX", "en-US"]).toContain(await loadEmailLocale(a.id));
  });
});
