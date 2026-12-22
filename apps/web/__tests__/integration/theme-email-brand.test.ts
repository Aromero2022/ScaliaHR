import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { randomBytes, randomUUID } from "node:crypto";
import pg from "pg";
import { PRESETS } from "@/lib/theme/presets";
import { integrationEnv } from "./helpers/env";
import { TestWorld, type TestTenant } from "./helpers/world";

/**
 * D18 (Phase 11, PR 7e-2b): the brand of the emails, against the local database.
 *
 * - theme_preset_accent(): the accent of each preset, the one of lib/theme/presets (compared here).
 * - email_logo(): the published light logo's copy, for worker_app alone; email_branding(): the published colors,
 *   with its shape kept (D22) and company.branding ignored even when its row comes back.
 * - stored_files: the copy (purpose email_logo) comes from a live logo of its tenant, once, never changes its
 *   source, follows its source's soft delete (so both fall due for the purge together), and is never deleted alone.
 */

const env = integrationEnv();
const workerUrl = process.env.WORKER_TEST_DB_URL;
if (!workerUrl) throw new Error("WORKER_TEST_DB_URL is not set: source scripts/supabase-test-env.sh");

const db = new pg.Client({ connectionString: env.dbUrl });
await db.connect();
const worker = new pg.Client({ connectionString: workerUrl });
await worker.connect();
// The guards' sessions run on a connection of their own: after a transaction-local set_config, the setting stays
// defined as '' for the rest of the session, which the users trigger cannot read as JSON (createTenant uses db).
const guarded = new pg.Client({ connectionString: env.dbUrl });
await guarded.connect();
const world = new TestWorld(env, db);

const claimsOf = (tenant: TestTenant) => ({ sub: tenant.admin.authId, tenant_id: tenant.id, role: "authenticated", aal: "aal2" });
const hash = () => randomBytes(32).toString("hex");

/** Runs `sql` as postgres with the tenant admin's claims (the guards' session), committed; the SQLSTATE and message. */
async function asAdmin(tenant: TestTenant, sql: string, params: unknown[] = []) {
  await guarded.query("BEGIN");
  try {
    await guarded.query("SELECT set_config('request.jwt.claims', $1, true)", [JSON.stringify(claimsOf(tenant))]);
    const result = await guarded.query(sql, params);
    await guarded.query("COMMIT");
    return { code: null as string | null, message: null as string | null, rows: result.rows as Record<string, unknown>[] };
  } catch (error) {
    await guarded.query("ROLLBACK");
    const e = error as { code?: string; message?: string };
    return { code: e.code ?? "unknown", message: e.message ?? null, rows: [] };
  }
}

interface FileRow {
  id: string;
  key: string;
}

const INSERT_FILE = `INSERT INTO public.stored_files (id, tenant_id, purpose, content_type, byte_size, width, height, sha256, source_file_id)
                     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING id::text, key`;

/** A file of the tenant, written by its admin through the guard (the bytes are not needed here). */
async function file(
  tenant: TestTenant,
  purpose: "logo" | "favicon" | "email_logo",
  options: { source?: string | null; width?: number; height?: number; size?: number; type?: string } = {},
) {
  const width = options.width ?? (purpose === "favicon" ? 64 : 300);
  const height = options.height ?? (purpose === "favicon" ? 64 : 80);
  return asAdmin(tenant, INSERT_FILE, [
    randomUUID(),
    tenant.id,
    purpose,
    options.type ?? "image/png",
    options.size ?? 2_000,
    width,
    height,
    hash(),
    options.source ?? null,
  ]);
}

async function made(tenant: TestTenant, purpose: "logo" | "favicon" | "email_logo", source: string | null = null): Promise<FileRow> {
  const result = await file(tenant, purpose, { source });
  if (result.code) throw new Error(`fixture ${purpose}: ${result.code} ${result.message}`);
  return result.rows[0] as unknown as FileRow;
}

/** A version written by the platform (postgres), which the guard lets insert it published. */
async function version(
  tenant: TestTenant,
  values: { status?: "draft" | "published"; preset?: string; primary?: string | null; light?: string | null; dark?: string | null },
): Promise<string> {
  const { rows } = await db.query<{ id: string }>(
    `INSERT INTO public.theme_versions (tenant_id, status, preset_id, primary_color, logo_light_file_id, logo_dark_file_id)
     VALUES ($1, $2, $3, $4, $5, $6) RETURNING id::text`,
    [tenant.id, values.status ?? "published", values.preset ?? "clean", values.primary ?? null, values.light ?? null, values.dark ?? null],
  );
  return rows[0]!.id;
}

const retire = (id: string) => db.query("UPDATE public.theme_versions SET status = 'retired' WHERE id = $1", [id]);
const emailLogo = async (tenantId: string) => (await worker.query("SELECT * FROM public.email_logo($1)", [tenantId])).rows;
const emailBranding = async (tenantId: string) => (await worker.query("SELECT * FROM public.email_branding($1)", [tenantId])).rows;

let withCopy: TestTenant;
let darkOnly: TestTenant;
let noCopy: TestTenant;
let draftOnly: TestTenant;
let suspended: TestTenant;
let noVersion: TestTenant;
let presetOnly: TestTenant;
let files: TestTenant;
let other: TestTenant;
let light: FileRow;
let copy: FileRow;

beforeAll(async () => {
  const created: TestTenant[] = [];
  for (let i = 0; i < 9; i += 1) created.push(await world.createTenant());
  [withCopy, darkOnly, noCopy, draftOnly, suspended, noVersion, presetOnly, files, other] = created as [
    TestTenant, TestTenant, TestTenant, TestTenant, TestTenant, TestTenant, TestTenant, TestTenant, TestTenant,
  ];

  light = await made(withCopy, "logo");
  copy = await made(withCopy, "email_logo", light.id);
  await version(withCopy, { primary: "#0f766e", light: light.id });

  await version(darkOnly, { primary: "#0f766e", dark: (await made(darkOnly, "logo")).id });
  await version(noCopy, { light: (await made(noCopy, "logo")).id });

  const draftLight = await made(draftOnly, "logo");
  await made(draftOnly, "email_logo", draftLight.id);
  await version(draftOnly, { status: "draft", primary: "#0f766e", light: draftLight.id });

  const suspendedLight = await made(suspended, "logo");
  await made(suspended, "email_logo", suspendedLight.id);
  await version(suspended, { primary: "#0f766e", light: suspendedLight.id });
  await db.query("UPDATE public.tenants SET suspended_at = now() WHERE id = $1", [suspended.id]);

  await version(presetOnly, { preset: "editorial", primary: null });
});

afterAll(async () => {
  await Promise.all([worker.end(), guarded.end()]);
  await world.cleanup();
  await db.end();
});

describe("theme_preset_accent (PR 7e-2b)", () => {
  it.each(Object.keys(PRESETS) as (keyof typeof PRESETS)[])("%s: the accent of lib/theme/presets, bit for bit", async (id) => {
    const { rows } = await db.query<{ accent: string | null }>("SELECT public.theme_preset_accent($1) AS accent", [id]);
    expect(rows[0]!.accent).toBe(PRESETS[id].light.colors.accent);
  });

  it("knows the presets of theme_versions_preset_check, and no other", async () => {
    const { rows } = await db.query<{ def: string }>(
      "SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conname = 'theme_versions_preset_check'",
    );
    const listed = [...rows[0]!.def.matchAll(/'([a-z]+)'::text/g)].map((m) => m[1]!).sort();
    expect(listed).toEqual(Object.keys(PRESETS).sort());
    const unknown = await db.query<{ accent: string | null }>("SELECT public.theme_preset_accent('aurora') AS accent");
    expect(unknown.rows[0]!.accent).toBeNull();
  });

  it("is executable by nobody: only the definer functions read it", async () => {
    const { rows } = await db.query<{ role: string }>(
      `SELECT r AS role FROM unnest(ARRAY['anon', 'authenticated', 'service_role', 'prisma_app', 'worker_app', 'email_enqueuer']) r
        WHERE has_function_privilege(r, 'public.theme_preset_accent(text)', 'EXECUTE')`,
    );
    expect(rows).toEqual([]);
  });
});

describe("email_logo (PR 7e-2b)", () => {
  it("is SECURITY DEFINER with an empty search_path, and only worker_app executes it", async () => {
    const { rows } = await db.query<{ role: string }>(
      `SELECT r AS role FROM unnest(ARRAY['anon', 'authenticated', 'service_role', 'prisma_app', 'worker_app', 'email_enqueuer']) r
        WHERE has_function_privilege(r, 'public.email_logo(uuid)', 'EXECUTE')`,
    );
    expect(rows).toEqual([{ role: "worker_app" }]);
    const fn = await db.query<{ prosecdef: boolean; proconfig: string[]; result: string }>(
      `SELECT prosecdef, proconfig, pg_get_function_result(oid) AS result FROM pg_proc WHERE oid = 'public.email_logo(uuid)'::regprocedure`,
    );
    expect(fn.rows).toEqual([
      {
        prosecdef: true,
        proconfig: ['search_path=""'],
        result: "TABLE(key text, content_type text, byte_size integer, width integer, height integer, sha256 text)",
      },
    ]);
  });

  it("gives the published light logo's copy", async () => {
    const { rows } = await db.query("SELECT key, content_type, byte_size, width, height, sha256 FROM public.stored_files WHERE id = $1", [copy.id]);
    expect(await emailLogo(withCopy.id)).toEqual(rows);
    expect(rows[0]).toMatchObject({ key: `${withCopy.id}/email_logo/${copy.id}.png`, content_type: "image/png" });
  });

  it("a light logo without a copy (7e-1): one row of nulls, so the worker logs no_copy", async () => {
    expect(await emailLogo(noCopy.id)).toEqual([{ key: null, content_type: null, byte_size: null, width: null, height: null, sha256: null }]);
  });

  it("no row for a dark logo alone, a draft, a suspended tenant, no version, or a tenant that does not exist", async () => {
    for (const tenantId of [darkOnly.id, draftOnly.id, suspended.id, noVersion.id, presetOnly.id, randomUUID()]) {
      expect(await emailLogo(tenantId), tenantId).toEqual([]);
    }
  });

  it("a retired version's logo is not the brand", async () => {
    const tenant = await world.createTenant();
    const own = await made(tenant, "logo");
    await made(tenant, "email_logo", own.id);
    const published = await version(tenant, { light: own.id });
    expect(await emailLogo(tenant.id)).toHaveLength(1);
    await retire(published);
    await version(tenant, { primary: "#0f766e" });
    expect(await emailLogo(tenant.id)).toEqual([]);
  });
});

describe("email_branding (D20, D22, PR 7e-2b)", () => {
  it("keeps its shape (D22), for worker_app alone", async () => {
    const fn = await db.query<{ result: string }>(
      "SELECT pg_get_function_result(oid) AS result FROM pg_proc WHERE oid = 'public.email_branding(uuid)'::regprocedure",
    );
    expect(fn.rows).toEqual([{ result: "TABLE(tenant_name text, logo_url text, primary_color text, locale text)" }]);
    const { rows } = await db.query<{ role: string }>(
      `SELECT r AS role FROM unnest(ARRAY['anon', 'authenticated', 'service_role', 'prisma_app', 'worker_app', 'email_enqueuer']) r
        WHERE has_function_privilege(r, 'public.email_branding(uuid)', 'EXECUTE')`,
    );
    expect(rows).toEqual([{ role: "worker_app" }]);
  });

  it("the published primary color; else the published preset's accent; else none (Scalia's), and never a logo URL", async () => {
    const name = async (t: TestTenant) => (await db.query<{ name: string }>("SELECT name FROM public.tenants WHERE id = $1", [t.id])).rows[0]!.name;
    expect(await emailBranding(withCopy.id)).toEqual([{ tenant_name: await name(withCopy), logo_url: null, primary_color: "#0f766e", locale: null }]);
    expect(await emailBranding(presetOnly.id)).toEqual([{ tenant_name: await name(presetOnly), logo_url: null, primary_color: "#9b1c31", locale: null }]);
    expect(await emailBranding(draftOnly.id)).toEqual([{ tenant_name: await name(draftOnly), logo_url: null, primary_color: null, locale: null }]);
    expect(await emailBranding(noVersion.id)).toEqual([{ tenant_name: await name(noVersion), logo_url: null, primary_color: null, locale: null }]);
    expect(await emailBranding(suspended.id)).toEqual([]);
  });

  it("ignores company.branding even when its row comes back", async () => {
    await db.query(
      `INSERT INTO public.system_configurations (tenant_id, key, value_json) VALUES
         ($1, 'company.branding', '{"logoUrl":"https://cdn.example.test/l.png","primaryColor":"#123456"}'),
         ($2, 'company.branding', '{"logoUrl":"https://cdn.example.test/l.png","primaryColor":"#123456"}')`,
      [withCopy.id, noVersion.id],
    );
    expect(await emailBranding(withCopy.id)).toMatchObject([{ logo_url: null, primary_color: "#0f766e" }]);
    expect(await emailBranding(noVersion.id)).toMatchObject([{ logo_url: null, primary_color: null }]);
  });
});

describe("stored_files: the email copy (PR 7e-2b)", () => {
  it("lets prisma_app insert source_file_id and never update it", async () => {
    const { rows } = await db.query<{ ins: boolean; upd: boolean }>(
      `SELECT has_column_privilege('prisma_app', 'public.stored_files', 'source_file_id', 'INSERT') AS ins,
              has_column_privilege('prisma_app', 'public.stored_files', 'source_file_id', 'UPDATE') AS upd`,
    );
    expect(rows).toEqual([{ ins: true, upd: false }]);
  });

  it("comes from a live logo of its own tenant, once; a logo names no source", async () => {
    const logo = await made(files, "logo");
    const favicon = await made(files, "favicon");
    const theirs = await made(other, "logo");
    const deleted = await made(files, "logo");
    expect((await asAdmin(files, "UPDATE public.stored_files SET deleted_at = now() WHERE id = $1", [deleted.id])).code).toBeNull();

    const first = await file(files, "email_logo", { source: logo.id });
    expect(first.code).toBeNull();
    const copyRow = first.rows[0] as unknown as FileRow;
    expect(copyRow.key).toBe(`${files.id}/email_logo/${copyRow.id}.png`);

    expect(await file(files, "email_logo", { source: logo.id })).toMatchObject({ code: "23505" });
    expect(await file(files, "email_logo")).toMatchObject({ code: "23514" });
    expect(await file(files, "logo", { source: logo.id })).toMatchObject({ code: "23514" });
    for (const source of [favicon.id, copyRow.id, deleted.id, theirs.id, randomUUID()]) {
      expect(await file(files, "email_logo", { source }), source).toMatchObject({ code: "23514", message: "storage.copy_source_invalid" });
    }
  });

  it.each([
    ["a WebP", { type: "image/webp" }],
    ["over 100 KiB", { size: 102_401 }],
    ["481 px wide", { width: 481 }],
    ["81 px high", { height: 81 }],
  ] as const)("refuses a copy %s", async (_label, options) => {
    const logo = await made(files, "logo");
    expect(await file(files, "email_logo", { source: logo.id, ...options })).toMatchObject({ code: "23514" });
    expect(await file(files, "email_logo", { source: logo.id, size: 102_400, width: 480, height: 80 })).toMatchObject({ code: null });
  });

  it("never changes its source, and is never deleted alone", async () => {
    const logo = await made(files, "logo");
    const logo2 = await made(files, "logo");
    const own = await made(files, "email_logo", logo.id);
    expect(await asAdmin(files, "UPDATE public.stored_files SET source_file_id = $2 WHERE id = $1", [own.id, logo2.id])).toMatchObject({
      code: "42501",
      message: "storage.file_frozen",
    });
    expect(await asAdmin(files, "UPDATE public.stored_files SET deleted_at = now() WHERE id = $1", [own.id])).toMatchObject({
      code: "P0001",
      message: "storage.copy_follows_source",
    });
  });

  it("follows its source's soft delete, by the same person at the same time, and its purge", async () => {
    const logo = await made(files, "logo");
    const own = await made(files, "email_logo", logo.id);
    expect((await asAdmin(files, "UPDATE public.stored_files SET deleted_at = now() WHERE id = $1", [logo.id])).code).toBeNull();
    const { rows } = await db.query<{ id: string; deleted_at: Date | null; deleted_by: string | null }>(
      "SELECT id::text, deleted_at, deleted_by::text FROM public.stored_files WHERE id = ANY($1::uuid[]) ORDER BY purpose",
      [[logo.id, own.id]],
    );
    const [copyRow, source] = [rows.find((r) => r.id === own.id)!, rows.find((r) => r.id === logo.id)!];
    expect(source.deleted_at).not.toBeNull();
    expect(copyRow.deleted_at?.getTime()).toBe(source.deleted_at?.getTime());
    expect(copyRow.deleted_by).toBe(files.admin.userId);
    expect(source.deleted_by).toBe(files.admin.userId);

    // 30 days later, the sweep purges both (their deleted_at moved back with triggers off).
    await db.query("BEGIN");
    await db.query("SET LOCAL session_replication_role = replica");
    await db.query("UPDATE public.stored_files SET deleted_at = now() - interval '31 days' WHERE id = ANY($1::uuid[])", [[logo.id, own.id]]);
    await db.query("COMMIT");
    const purged = await worker.query<{ id: string; key: string }>("SELECT id::text, key FROM public.storage_purge(1000)");
    expect(purged.rows.map((r) => r.id)).toEqual(expect.arrayContaining([logo.id, own.id]));
    expect(purged.rows.find((r) => r.id === own.id)?.key).toBe(own.key);
  });

  it("a logo that a version names stays, and so does its copy", async () => {
    expect(await asAdmin(withCopy, "UPDATE public.stored_files SET deleted_at = now() WHERE id = $1", [light.id])).toMatchObject({
      code: "P0001",
      message: "storage.file_in_use",
    });
    const { rows } = await db.query("SELECT deleted_at FROM public.stored_files WHERE id = $1", [copy.id]);
    expect(rows).toEqual([{ deleted_at: null }]);
  });
});
