import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { randomBytes, randomUUID } from "node:crypto";
import pg from "pg";
import { PRESET_IDS } from "@/lib/theme/tokens";
import { integrationEnv } from "./helpers/env";
import { TestWorld, type TestTenant, type TestUser } from "./helpers/world";

/**
 * D18 (Phase 11, PR 7c): the versions of a tenant's theme against the local database, with the role that would
 * break each rule: prisma_app (a real session with a person's claims), anon and authenticated (the Data API) and
 * postgres (the platform). Two tenants: nothing crosses.
 *
 * - A version is read with admin.manage_theme (view or edit) and a draft is written only by prisma_app with edit
 *   and AAL2; the RESTRICTIVE policies ask for the same whatever permissive policy comes later.
 * - theme_publish, theme_restore and theme_reset check the key and AAL2 themselves, lock the tenant's versions and
 *   write THEME_UPDATED with the change. A published or retired version never changes, for postgres either; a
 *   restore is a new published version copied from a retired one, which stays as it was, and the draft is kept.
 * - The files a version names are the tenant's, live and of their purpose, and none of them is soft deleted while a
 *   version names it.
 * - login_brand and login_brand_file (the login before a session) answer only for an active tenant with a
 *   published version that has the opt-in; every other case is the same empty answer.
 */

const env = integrationEnv();
const db = new pg.Client({ connectionString: env.dbUrl });
await db.connect();
const app = new pg.Client({ connectionString: env.prismaAppDbUrl });
await app.connect();
const world = new TestWorld(env, db);

let a: TestTenant;
let b: TestTenant;
/** The login's tenant. Every tenant is made first: a transaction that set claims leaves the setting empty on db. */
let c: TestTenant;
/** PR 7e-2a: the brand a session's tenant reads (tenant_brand_file, tenant_theme), created with the others. */
let d: TestTenant;
/** admin.manage_theme (view) only, in tenant a. */
let viewer: TestUser;

function claimsOf(user: TestUser, aal: "aal1" | "aal2" = "aal2"): string {
  const claims = JSON.parse(Buffer.from(user.token.split(".")[1]!, "base64url").toString()) as Record<string, unknown>;
  return JSON.stringify({ ...claims, aal });
}

/** Runs `fn` on `client` with the user's claims (none: no session), in a transaction that is rolled back. */
async function asUser<T>(client: pg.Client, user: TestUser | null, fn: () => Promise<T>, aal: "aal1" | "aal2" = "aal2"): Promise<T> {
  await client.query("BEGIN");
  try {
    if (user) await client.query("SELECT set_config('request.jwt.claims', $1, true)", [claimsOf(user, aal)]);
    return await fn();
  } finally {
    await client.query("ROLLBACK");
  }
}

/** Runs `fn` as prisma_app with the user's claims and commits. */
async function committed<T>(user: TestUser, fn: () => Promise<T>): Promise<T> {
  await app.query("BEGIN");
  try {
    await app.query("SELECT set_config('request.jwt.claims', $1, true)", [claimsOf(user)]);
    const out = await fn();
    await app.query("COMMIT");
    return out;
  } catch (error) {
    await app.query("ROLLBACK");
    throw error;
  }
}

type Failure = { code?: string; message: string } | null;

/** The error of one statement, inside a savepoint so the transaction goes on. */
async function failure(client: pg.Client, sql: string, params: unknown[] = []): Promise<Failure> {
  await client.query("SAVEPOINT s");
  try {
    await client.query(sql, params);
    await client.query("RELEASE SAVEPOINT s");
    return null;
  } catch (error) {
    await client.query("ROLLBACK TO SAVEPOINT s");
    const e = error as { code?: string; message: string };
    return { code: e.code, message: e.message };
  }
}

const changed = async (client: pg.Client, sql: string, params: unknown[] = []) => (await client.query(sql, params)).rowCount ?? 0;

interface Version {
  id: string;
  version: number;
  status: string;
  preset_id: string;
  login_brand: boolean;
  logo_light_file_id: string | null;
  logo_dark_file_id: string | null;
  login_background_file_id: string | null;
  favicon_file_id: string | null;
  primary_color: string | null;
  secondary_color: string | null;
  font_id: string | null;
  restored_from_version: number | null;
  /** As the database wrote it, to the microsecond: what publishing compares. */
  updated_at: string;
  published_at: string | null;
  retired_at: string | null;
}

const COLUMNS = `id, version, status, preset_id, login_brand, logo_light_file_id, logo_dark_file_id, login_background_file_id,
  favicon_file_id, primary_color, secondary_color, font_id, restored_from_version, updated_at::text AS updated_at, published_at::text AS published_at, retired_at::text AS retired_at`;

/** Every version of the tenant, read by postgres, oldest first. */
async function versionsOf(tenantId: string): Promise<Version[]> {
  return (await db.query<Version>(`SELECT ${COLUMNS} FROM public.theme_versions WHERE tenant_id = $1 ORDER BY version`, [tenantId])).rows;
}

const one = async (id: string): Promise<Version> =>
  (await db.query<Version>(`SELECT ${COLUMNS} FROM public.theme_versions WHERE id = $1`, [id])).rows[0]!;

interface Draft {
  preset_id?: string;
  login_brand?: boolean;
  logo_light_file_id?: string | null;
  logo_dark_file_id?: string | null;
  login_background_file_id?: string | null;
  favicon_file_id?: string | null;
  primary_color?: string | null;
  secondary_color?: string | null;
  font_id?: string | null;
}

const INSERT_DRAFT_ROW = `INSERT INTO public.theme_versions (tenant_id, preset_id, login_brand, logo_light_file_id, logo_dark_file_id, login_background_file_id,
  primary_color, secondary_color, font_id, favicon_file_id)
  VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`;
const INSERT_DRAFT = `${INSERT_DRAFT_ROW} RETURNING ${COLUMNS}`;
const draftParams = (tenantId: string, d: Draft) => [
  tenantId,
  d.preset_id ?? "clean",
  d.login_brand ?? false,
  d.logo_light_file_id ?? null,
  d.logo_dark_file_id ?? null,
  d.login_background_file_id ?? null,
  d.primary_color ?? null,
  d.secondary_color ?? null,
  d.font_id ?? null,
  d.favicon_file_id ?? null,
];

/** A new draft of the user's tenant, written by prisma_app and committed. */
async function newDraft(tenant: TestTenant, d: Draft = {}): Promise<Version> {
  return committed(tenant.admin, async () => (await app.query<Version>(INSERT_DRAFT, draftParams(tenant.id, d))).rows[0]!);
}

/** Publishes the tenant's draft as it is now, through theme_publish, and commits; the version number. */
async function publish(tenant: TestTenant, draft: Version): Promise<number> {
  const now = await one(draft.id);
  return committed(tenant.admin, async () =>
    (await app.query<{ v: number }>("SELECT public.theme_publish($1, $2::timestamptz) AS v", [draft.id, now.updated_at])).rows[0]!.v,
  );
}

const published = async (tenantId: string) => (await versionsOf(tenantId)).find((v) => v.status === "published") ?? null;

interface StoredFile {
  id: string;
  sha256: string;
}

/**
 * A row of stored_files of the tenant (no object in the bucket: these functions read only the row), committed. A
 * favicon is 64 × 64 (PR 7e-2a: a square of 32 to 512 px); the others 10 × 10.
 */
async function storedFile(tenant: TestTenant, purpose: "logo" | "login_background" | "favicon"): Promise<StoredFile> {
  const file = { id: randomUUID(), sha256: randomBytes(32).toString("hex") };
  const side = purpose === "favicon" ? 64 : 10;
  await db.query("BEGIN");
  try {
    await db.query("SELECT set_config('request.jwt.claims', $1, true)", [claimsOf(tenant.admin)]);
    await db.query(
      `INSERT INTO public.stored_files (id, tenant_id, purpose, content_type, byte_size, width, height, sha256)
       VALUES ($1, $2, $3, 'image/png', 100, $5, $5, $4)`,
      [file.id, tenant.id, purpose, file.sha256, side],
    );
    await db.query("COMMIT");
  } catch (error) {
    await db.query("ROLLBACK");
    throw error;
  }
  return file;
}

const SOFT_DELETE = "UPDATE public.stored_files SET deleted_at = now() WHERE id = $1";

interface Audit {
  user_id: string | null;
  entity: string;
  entity_id: string;
  diff: Record<string, unknown>;
}

async function audits(tenantId: string): Promise<Audit[]> {
  return (
    await db.query<Audit>(
      `SELECT user_id::text AS user_id, entity, entity_id, diff FROM public.audit_logs
       WHERE tenant_id = $1 AND action = 'THEME_UPDATED' ORDER BY created_at, id`,
      [tenantId],
    )
  ).rows;
}

beforeAll(async () => {
  a = await world.createTenant();
  b = await world.createTenant();
  c = await world.createTenant();
  d = await world.createTenant();
  // A custom role with the key (edit) for each tenant's admin, as the backfill gives Owner and HR Administrator;
  // a.manager reads with view; a.employee holds nothing of it.
  for (const tenant of [a, b, c, d]) {
    await world.grantRoleTo(tenant.id, await world.createCustomRole(tenant.id, [["admin.manage_theme", "edit"]], "self"), tenant.admin.userId);
  }
  viewer = a.manager;
  await world.grantRoleTo(a.id, await world.createCustomRole(a.id, [["admin.manage_theme", "view"]], "self"), viewer.userId);
});

afterAll(async () => {
  try {
    await world.cleanup();
  } finally {
    await app.end();
    await db.end();
  }
});

describe("theme_versions: who reads and writes", () => {
  it("prisma_app writes a draft with the key (edit) and AAL2; view, no key, AAL1 and another tenant are refused", async () => {
    await asUser(app, a.admin, async () => {
      const { rows } = await app.query<Version & { created_by: string }>(
        `${INSERT_DRAFT_ROW} RETURNING ${COLUMNS}, created_by::text AS created_by`,
        draftParams(a.id, { preset_id: "glass" }),
      );
      expect(rows[0]).toMatchObject({ status: "draft", preset_id: "glass", restored_from_version: null, published_at: null });
      expect(rows[0]!.version).toBeGreaterThanOrEqual(1);
      expect(rows[0]!.created_by).toBe(a.admin.userId);
    });
    for (const [user, aal] of [
      [viewer, "aal2"],
      [a.employee, "aal2"],
      [a.admin, "aal1"],
    ] as const) {
      await asUser(app, user, async () => expect((await failure(app, INSERT_DRAFT, draftParams(a.id, {})))?.code).toBe("42501"), aal);
    }
    await asUser(app, a.admin, async () => expect((await failure(app, INSERT_DRAFT, draftParams(b.id, {})))?.code).toBe("42501"));
  });

  it("prisma_app sets neither the status, the number, the stamps nor the restored version, and deletes nothing", async () => {
    await asUser(app, a.admin, async () => {
      for (const column of ["status", "version", "created_by", "published_at", "retired_at", "restored_from_version"]) {
        const value = column === "status" ? "'published'" : column === "version" || column === "restored_from_version" ? "1" : "NULL";
        const sql = `INSERT INTO public.theme_versions (tenant_id, ${column}) VALUES ($1, ${value})`;
        expect((await failure(app, sql, [a.id]))?.code, column).toBe("42501");
      }
    });
    const draft = await newDraft(a);
    await asUser(app, a.admin, async () => {
      expect((await failure(app, "UPDATE public.theme_versions SET status = 'published' WHERE id = $1", [draft.id]))?.code).toBe("42501");
      expect((await failure(app, "DELETE FROM public.theme_versions WHERE id = $1", [draft.id]))?.code).toBe("42501");
    });
    // postgres, the platform, can delete; it never needs to here. The rest of the suite reads a clean tenant.
    await db.query("DELETE FROM public.theme_versions WHERE tenant_id = $1", [a.id]);
  });

  it("view reads the tenant's versions; no key reads nothing; nobody reads or changes another tenant's", async () => {
    const mine = await newDraft(a, { preset_id: "soft" });
    const theirs = await newDraft(b, { preset_id: "bento" });
    const ids = async (user: TestUser) =>
      asUser(app, user, async () => (await app.query<{ id: string }>("SELECT id FROM public.theme_versions")).rows.map((r) => r.id));
    expect(await ids(viewer)).toEqual([mine.id]);
    expect(await ids(a.admin)).toEqual([mine.id]);
    expect(await ids(a.employee)).toEqual([]);
    expect(await ids(b.admin)).toEqual([theirs.id]);
    await asUser(app, viewer, async () =>
      expect(await changed(app, "UPDATE public.theme_versions SET preset_id = 'glass' WHERE id = $1", [mine.id])).toBe(0),
    );
    await asUser(app, a.admin, async () => {
      expect(await changed(app, "UPDATE public.theme_versions SET preset_id = 'glass' WHERE id = $1", [theirs.id])).toBe(0);
      expect(await changed(app, "UPDATE public.theme_versions SET preset_id = 'glass' WHERE id = $1", [mine.id])).toBe(1);
    });
    await asUser(
      app,
      a.admin,
      async () => expect(await changed(app, "UPDATE public.theme_versions SET preset_id = 'glass' WHERE id = $1", [mine.id])).toBe(0),
      "aal1",
    );
    expect((await one(theirs.id)).preset_id).toBe("bento");
    await db.query("DELETE FROM public.theme_versions WHERE tenant_id IN ($1, $2)", [a.id, b.id]);
  });

  it("the Data API reaches neither the table nor any theme function, for anon or authenticated", async () => {
    for (const client of [world.anon, a.admin.client]) {
      expect((await client.from("theme_versions").select("id")).error?.code).toBe("42501");
      expect((await client.rpc("login_brand", { p_slug: a.slug })).error?.code).toBe("42501");
      expect((await client.rpc("login_brand_file", { p_slug: a.slug, p_file_id: randomUUID(), p_sha256: "0".repeat(64) })).error?.code).toBe(
        "42501",
      );
      expect((await client.rpc("tenant_theme", { p_tenant_id: a.id })).error?.code).toBe("42501");
      // PR 7e-2a: what /api/brand reads, only through the server.
      expect((await client.rpc("tenant_brand_file", { p_tenant_id: a.id, p_file_id: randomUUID(), p_sha256: "0".repeat(64) })).error?.code).toBe(
        "42501",
      );
      expect((await client.rpc("theme_publish", { p_draft_id: randomUUID(), p_expected_updated_at: new Date().toISOString() })).error?.code).toBe(
        "42501",
      );
      expect((await client.rpc("theme_restore", { p_version_id: randomUUID(), p_expected_published_id: null })).error?.code).toBe("42501");
      expect((await client.rpc("theme_reset", { p_expected_published_id: null })).error?.code).toBe("42501");
    }
  });

  it("the theme functions refuse without a session, without the key, with view only and at AAL1", async () => {
    const draft = await newDraft(a);
    const sql = "SELECT public.theme_publish($1, $2::timestamptz)";
    const params = [draft.id, draft.updated_at];
    expect(await asUser(app, null, async () => (await failure(app, sql, params))?.message)).toBe("theme.no_session");
    expect(await asUser(app, a.employee, async () => (await failure(app, sql, params))?.message)).toBe("theme.not_allowed");
    expect(await asUser(app, viewer, async () => (await failure(app, sql, params))?.message)).toBe("theme.not_allowed");
    expect(await asUser(app, a.admin, async () => (await failure(app, sql, params))?.message, "aal1")).toBe("theme.aal2_required");
    for (const [fn, args] of [
      ["theme_restore($1, NULL)", [randomUUID()]],
      ["theme_reset(NULL)", []],
    ] as const) {
      expect(await asUser(app, a.employee, async () => (await failure(app, `SELECT public.${fn}`, [...args]))?.message), fn).toBe("theme.not_allowed");
      expect(await asUser(app, a.admin, async () => (await failure(app, `SELECT public.${fn}`, [...args]))?.message, "aal1"), fn).toBe(
        "theme.aal2_required",
      );
    }
    // Another tenant's draft is the same answer as one that does not exist (D21).
    expect(await asUser(app, b.admin, async () => (await failure(app, sql, params))?.message)).toBe("theme.not_draft");
    expect(await asUser(app, a.admin, async () => (await failure(app, sql, [randomUUID(), draft.updated_at]))?.message)).toBe("theme.not_draft");
    expect((await one(draft.id)).status).toBe("draft");
    await db.query("DELETE FROM public.theme_versions WHERE tenant_id = $1", [a.id]);
  });

  it("the preset CHECK names exactly PRESET_IDS", async () => {
    const { rows } = await db.query<{ def: string }>(
      "SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conname = 'theme_versions_preset_check'",
    );
    const named = [...rows[0]!.def.matchAll(/'([a-z]+)'::text/g)].map((m) => m[1]);
    expect([...named].sort()).toEqual([...PRESET_IDS].sort());
    await asUser(app, a.admin, async () =>
      expect((await failure(app, INSERT_DRAFT, draftParams(a.id, { preset_id: "neon" })))?.code).toBe("23514"),
    );
  });
});

describe("theme_versions: publish, restore and back to Clean", () => {
  let logo: StoredFile;
  let background: StoredFile;
  let v1: Version;
  let v2: Version;

  beforeAll(async () => {
    logo = await storedFile(a, "logo");
    background = await storedFile(a, "login_background");
  });

  it("publishes the draft: the version in force, its audit entry with the change, and one draft and one published at most", async () => {
    v1 = await newDraft(a, {
      preset_id: "glass",
      login_brand: true,
      logo_light_file_id: logo.id,
      login_background_file_id: background.id,
      primary_color: "#0f766e",
      font_id: "inter",
    });
    await asUser(app, a.admin, async () => expect((await failure(app, INSERT_DRAFT, draftParams(a.id, {})))?.code).toBe("23505"));
    expect(await publish(a, v1)).toBe(v1.version);
    const now = await one(v1.id);
    expect(now).toMatchObject({ status: "published", retired_at: null });
    expect(now.published_at).not.toBeNull();
    expect(
      (await asUser(app, a.employee, async () => (await app.query("SELECT preset_id FROM public.tenant_theme($1)", [a.id])).rows))
    ).toEqual([{ preset_id: "glass" }]);
    expect((await audits(a.id)).at(-1)).toEqual({
      user_id: a.admin.userId,
      entity: "theme_version",
      entity_id: v1.id,
      diff: {
        action: "publish",
        version: v1.version,
        retired_version: null,
        preset: ["clean", "glass"],
        login_brand: [false, true],
        logo_light: [null, logo.id],
        logo_dark: [null, null],
        login_background: [null, background.id],
        // PR 7e-2a: the favicon, [before, after].
        favicon: [null, null],
        // PR 7f-2: Glass's background, [before, after].
        glass_background: [null, null],
        // PR 7f-3: Glass's variant, [before, after]; no version counts as «Panel».
        glass_variant: ["panel", "panel"],
        // PR 7d: the brand values, null for the preset's own.
        primary: [null, "#0f766e"],
        secondary: [null, null],
        font: [null, "inter"],
      },
    });
    // A second published version is refused by the index, for postgres too.
    const second = await asUser(db, null, async () =>
      failure(db, "INSERT INTO public.theme_versions (tenant_id, status) VALUES ($1, 'published')", [a.id]),
    );
    expect(second?.code).toBe("23505");
  });

  it("refuses a draft changed after it was read, and publishes it as read again; the old version is retired", async () => {
    v2 = await newDraft(a, { preset_id: "soft" });
    await committed(a.admin, async () => app.query("UPDATE public.theme_versions SET preset_id = 'midnight' WHERE id = $1", [v2.id]));
    const stale = await asUser(app, a.admin, async () =>
      (await failure(app, "SELECT public.theme_publish($1, $2::timestamptz)", [v2.id, v2.updated_at]))?.message,
    );
    expect(stale).toBe("theme.draft_changed");
    const was = await one(v1.id);
    expect(await publish(a, v2)).toBe(v2.version);
    const [first, second] = await Promise.all([one(v1.id), one(v2.id)]);
    expect(first.status).toBe("retired");
    expect(first.retired_at).not.toBeNull();
    // Retiring changes only the status and its stamp.
    expect({ ...first, status: was.status, retired_at: was.retired_at }).toEqual(was);
    expect(second).toMatchObject({ status: "published", preset_id: "midnight" });
    expect((await audits(a.id)).at(-1)?.diff).toMatchObject({ action: "publish", version: v2.version, retired_version: v1.version, preset: ["glass", "midnight"] });
  });

  it("a published or retired version never changes, for prisma_app or postgres", async () => {
    for (const id of [v1.id, v2.id]) {
      await asUser(app, a.admin, async () =>
        expect(await changed(app, "UPDATE public.theme_versions SET preset_id = 'bento' WHERE id = $1", [id])).toBe(0),
      );
      await asUser(db, null, async () => {
        expect((await failure(db, "UPDATE public.theme_versions SET preset_id = 'bento' WHERE id = $1", [id]))?.message).toBe("theme.not_draft");
        expect((await failure(db, "UPDATE public.theme_versions SET login_brand = NOT login_brand WHERE id = $1", [id]))?.message).toBe(
          "theme.not_draft",
        );
        expect((await failure(db, "UPDATE public.theme_versions SET status = 'draft', published_at = NULL, retired_at = NULL WHERE id = $1", [id]))?.message).toBe(
          "theme.not_draft",
        );
        expect((await failure(db, "UPDATE public.theme_versions SET version = version + 100 WHERE id = $1", [id]))?.message).toBe(
          "theme.identity_frozen",
        );
      });
    }
    // Retiring changes nothing else of it either.
    await asUser(db, null, async () =>
      expect((await failure(db, "UPDATE public.theme_versions SET status = 'retired', preset_id = 'bento' WHERE id = $1", [v2.id]))?.message).toBe(
        "theme.not_draft",
      ),
    );
  });

  it("restores a retired version as a new published one; the source and the draft stay as they were", async () => {
    const draft = await newDraft(a, { preset_id: "editorial" });
    const source = await one(v1.id);
    const sql = "SELECT public.theme_restore($1, $2) AS v";
    // The published version the administrator saw is not the one in force: refused.
    expect(await asUser(app, a.admin, async () => (await failure(app, sql, [v1.id, v1.id]))?.message)).toBe("theme.published_changed");
    expect(await asUser(app, a.admin, async () => (await failure(app, sql, [v1.id, null]))?.message)).toBe("theme.published_changed");
    // Only a retired version of the tenant is restored.
    for (const id of [v2.id, draft.id, randomUUID()]) {
      expect(await asUser(app, a.admin, async () => (await failure(app, sql, [id, v2.id]))?.message), id).toBe("theme.not_restorable");
    }
    const restored = await committed(a.admin, async () => (await app.query<{ v: number }>(sql, [v1.id, v2.id])).rows[0]!.v);
    const all = await versionsOf(a.id);
    const copy = all.find((v) => v.version === restored)!;
    expect(restored).toBeGreaterThan(draft.version);
    expect(copy).toMatchObject({
      status: "published",
      restored_from_version: v1.version,
      preset_id: "glass",
      login_brand: true,
      logo_light_file_id: logo.id,
      login_background_file_id: background.id,
      primary_color: "#0f766e",
      secondary_color: null,
      font_id: "inter",
    });
    expect(await one(v1.id)).toEqual(source);
    expect(await one(draft.id)).toEqual(draft);
    expect((await one(v2.id)).status).toBe("retired");
    expect((await audits(a.id)).at(-1)).toEqual({
      user_id: a.admin.userId,
      entity: "theme_version",
      entity_id: copy.id,
      diff: {
        action: "restore",
        version: restored,
        restored_from: v1.version,
        retired_version: v2.version,
        preset: ["midnight", "glass"],
        login_brand: [false, true],
        logo_light: [null, logo.id],
        logo_dark: [null, null],
        login_background: [null, background.id],
        // PR 7e-2a: the favicon, [before, after].
        favicon: [null, null],
        // PR 7f-2: Glass's background, [before, after].
        glass_background: [null, null],
        // PR 7f-3: Glass's variant, [before, after]; no version counts as «Panel».
        glass_variant: ["panel", "panel"],
        primary: [null, "#0f766e"],
        secondary: [null, null],
        font: [null, "inter"],
      },
    });
    // Another tenant restores nothing of a.
    const now = (await published(a.id))!;
    expect(await asUser(app, b.admin, async () => (await failure(app, sql, [v1.id, null]))?.message)).toBe("theme.not_restorable");
    expect((await published(a.id))!.id).toBe(now.id);
  });

  it("goes back to Clean: the published version is retired, the draft is kept, and the audit entry says so", async () => {
    const before = (await published(a.id))!;
    const draft = (await versionsOf(a.id)).find((v) => v.status === "draft")!;
    const sql = "SELECT public.theme_reset($1) AS v";
    expect(await asUser(app, a.admin, async () => (await failure(app, sql, [v1.id]))?.message)).toBe("theme.published_changed");
    expect(await committed(a.admin, async () => (await app.query<{ v: number }>(sql, [before.id])).rows[0]!.v)).toBe(before.version);
    expect(await published(a.id)).toBeNull();
    expect((await one(before.id)).status).toBe("retired");
    expect(await one(draft.id)).toEqual(draft);
    expect(await asUser(app, a.employee, async () => (await app.query("SELECT * FROM public.tenant_theme($1)", [a.id])).rowCount)).toBe(0);
    expect((await audits(a.id)).at(-1)).toEqual({
      user_id: a.admin.userId,
      entity: "theme_version",
      entity_id: before.id,
      diff: {
        action: "reset",
        retired_version: before.version,
        preset: ["glass", "clean"],
        login_brand: [true, false],
        logo_light: [logo.id, null],
        logo_dark: [null, null],
        login_background: [background.id, null],
        // PR 7e-2a: the favicon, [before, after].
        favicon: [null, null],
        // PR 7f-2: Glass's background, [before, after].
        glass_background: [null, null],
        // PR 7f-3: Glass's variant, [before, after]; no version counts as «Panel».
        glass_variant: ["panel", "panel"],
        primary: ["#0f766e", null],
        secondary: [null, null],
        font: ["inter", null],
      },
    });
    expect(await asUser(app, a.admin, async () => (await failure(app, sql, [null]))?.message)).toBe("theme.not_published");
    // With nothing published, a restore expects none.
    const back = await committed(a.admin, async () => (await app.query<{ v: number }>("SELECT public.theme_restore($1, NULL) AS v", [v2.id])).rows[0]!.v);
    expect((await published(a.id))?.version).toBe(back);
    expect((await audits(a.id)).at(-1)?.diff).toMatchObject({ action: "restore", retired_version: null, preset: ["clean", "midnight"] });
  });

});

describe("theme_versions: the files a version names", () => {
  it("takes only the tenant's live files of their purpose", async () => {
    const tenant = b;
    const logo = await storedFile(tenant, "logo");
    const background = await storedFile(tenant, "login_background");
    const foreign = await storedFile(a, "logo");
    const favicon = await storedFile(tenant, "favicon");
    const gone = await storedFile(tenant, "logo");
    await committed(tenant.admin, async () => app.query(SOFT_DELETE, [gone.id]));
    for (const [name, draft] of [
      ["a background as the logo", { logo_light_file_id: background.id }],
      ["a logo as the background", { login_background_file_id: logo.id }],
      ["another tenant's logo", { logo_dark_file_id: foreign.id }],
      ["a logo as the favicon", { favicon_file_id: logo.id }],
      ["a favicon as the logo", { logo_light_file_id: favicon.id }],
      ["another tenant's logo as the favicon", { favicon_file_id: foreign.id }],
      ["a deleted logo", { logo_light_file_id: gone.id }],
      ["a file that does not exist", { logo_light_file_id: randomUUID() }],
    ] as const) {
      const refused = await asUser(app, tenant.admin, async () => failure(app, INSERT_DRAFT, draftParams(tenant.id, draft)));
      expect(refused, name).toEqual({ code: "23514", message: "theme.file_not_valid" });
    }
    await asUser(app, tenant.admin, async () =>
      expect(
        (await app.query(INSERT_DRAFT, draftParams(tenant.id, { logo_light_file_id: logo.id, login_background_file_id: background.id, favicon_file_id: favicon.id })))
          .rowCount,
      ).toBe(1),
    );
  });

  it("refuses the soft delete of a file a draft, a published or a retired version names; one no version names goes", async () => {
    const tenant = b;
    const inDraft = await storedFile(tenant, "logo");
    const inPublished = await storedFile(tenant, "logo");
    const inRetired = await storedFile(tenant, "login_background");
    const faviconRetired = await storedFile(tenant, "favicon");
    const faviconPublished = await storedFile(tenant, "favicon");
    const faviconDraft = await storedFile(tenant, "favicon");
    const free = await storedFile(tenant, "logo");
    const freeFavicon = await storedFile(tenant, "favicon");
    const first = await newDraft(tenant, { login_background_file_id: inRetired.id, favicon_file_id: faviconRetired.id });
    await publish(tenant, first);
    const second = await newDraft(tenant, { logo_dark_file_id: inPublished.id, favicon_file_id: faviconPublished.id });
    await publish(tenant, second);
    await newDraft(tenant, { logo_light_file_id: inDraft.id, favicon_file_id: faviconDraft.id });
    for (const [name, file] of [
      ["draft", inDraft],
      ["published", inPublished],
      ["retired", inRetired],
      ["the draft's favicon", faviconDraft],
      ["the published favicon", faviconPublished],
      ["the retired favicon", faviconRetired],
    ] as const) {
      const refused = await asUser(app, tenant.admin, async () => failure(app, SOFT_DELETE, [file.id]));
      expect(refused, name).toEqual({ code: "P0001", message: "storage.file_in_use" });
    }
    await asUser(app, tenant.admin, async () => expect(await changed(app, SOFT_DELETE, [free.id])).toBe(1));
    await asUser(app, tenant.admin, async () => expect(await changed(app, SOFT_DELETE, [freeFavicon.id])).toBe(1));
  });
});

describe("login_brand and login_brand_file: the login before a session", () => {
  let tenant: TestTenant;
  let light: StoredFile;
  let dark: StoredFile;
  let background: StoredFile;
  let favicon: StoredFile;

  const brand = (slug: string) => app.query("SELECT * FROM public.login_brand($1)", [slug]);
  const file = (slug: string, id: string, sha256: string) => app.query("SELECT * FROM public.login_brand_file($1, $2, $3)", [slug, id, sha256]);

  beforeAll(async () => {
    tenant = c;
    light = await storedFile(tenant, "logo");
    dark = await storedFile(tenant, "logo");
    background = await storedFile(tenant, "login_background");
    favicon = await storedFile(tenant, "favicon");
  });

  it("answers nothing before a published version, and nothing for a draft's opt-in", async () => {
    await newDraft(tenant, { login_brand: true, logo_light_file_id: light.id });
    expect((await brand(tenant.slug)).rowCount).toBe(0);
    expect((await file(tenant.slug, light.id, light.sha256)).rowCount).toBe(0);
  });

  it("answers nothing for a published version without the opt-in", async () => {
    await db.query("DELETE FROM public.theme_versions WHERE tenant_id = $1", [tenant.id]);
    await publish(tenant, await newDraft(tenant, { preset_id: "soft", logo_light_file_id: light.id }));
    expect((await brand(tenant.slug)).rowCount).toBe(0);
    expect((await file(tenant.slug, light.id, light.sha256)).rowCount).toBe(0);
  });

  it("with the opt-in published: the name, the preset and each file by id and hash, to prisma_app without a session", async () => {
    await publish(
      tenant,
      await newDraft(tenant, {
        preset_id: "midnight",
        login_brand: true,
        logo_light_file_id: light.id,
        logo_dark_file_id: dark.id,
        login_background_file_id: background.id,
        favicon_file_id: favicon.id,
        primary_color: "#be185d",
        secondary_color: "#1f2a44",
        font_id: "atkinson-hyperlegible",
      }),
    );
    const { rows: names } = await db.query<{ name: string }>("SELECT name FROM public.tenants WHERE id = $1", [tenant.id]);
    expect((await brand(tenant.slug)).rows).toEqual([
      {
        tenant_name: names[0]!.name,
        preset_id: "midnight",
        logo_light_file_id: light.id,
        logo_light_sha256: light.sha256,
        logo_dark_file_id: dark.id,
        logo_dark_sha256: dark.sha256,
        login_background_file_id: background.id,
        login_background_sha256: background.sha256,
        primary_color: "#be185d",
        secondary_color: "#1f2a44",
        font_id: "atkinson-hyperlegible",
        // PR 7e-2a: the favicon, last, so a reader of the release before reads the rest unchanged.
        favicon_file_id: favicon.id,
        favicon_sha256: favicon.sha256,
      },
    ]);
    for (const [f, purpose] of [
      [light, "logo"],
      [dark, "logo"],
      [background, "login_background"],
      [favicon, "favicon"],
    ] as const) {
      expect((await file(tenant.slug, f.id, f.sha256)).rows).toEqual([
        { tenant_id: tenant.id, key: `${tenant.id}/${purpose}/${f.id}.png`, content_type: "image/png", byte_size: 100, sha256: f.sha256 },
      ]);
    }
  });

  it("answers nothing for another hash, a file the version does not name, another subdomain, an unknown one or a suspended tenant", async () => {
    const other = await storedFile(tenant, "logo");
    expect((await file(tenant.slug, light.id, randomBytes(32).toString("hex"))).rowCount).toBe(0);
    expect((await file(tenant.slug, other.id, other.sha256)).rowCount).toBe(0);
    expect((await file(a.slug, light.id, light.sha256)).rowCount).toBe(0);
    expect((await brand(`it-${randomUUID().slice(0, 8)}`)).rowCount).toBe(0);
    expect((await brand(tenant.id)).rowCount).toBe(0);
    await db.query("BEGIN");
    try {
      await db.query("UPDATE public.tenants SET suspended_at = now() WHERE id = $1", [tenant.id]);
      expect((await db.query("SELECT * FROM public.login_brand($1)", [tenant.slug])).rowCount).toBe(0);
      expect((await db.query("SELECT * FROM public.login_brand_file($1, $2, $3)", [tenant.slug, light.id, light.sha256])).rowCount).toBe(0);
    } finally {
      await db.query("ROLLBACK");
    }
    expect((await brand(tenant.slug)).rowCount).toBe(1);
  });

  it("answers nothing once the tenant goes back to Clean", async () => {
    const now = (await published(tenant.id))!;
    await committed(tenant.admin, async () => app.query("SELECT public.theme_reset($1)", [now.id]));
    expect((await brand(tenant.slug)).rowCount).toBe(0);
    expect((await file(tenant.slug, light.id, light.sha256)).rowCount).toBe(0);
  });
});

describe("tenant_brand_file and tenant_theme: the brand of a session's tenant (PR 7e-2a)", () => {
  let tenant: TestTenant;
  let light: StoredFile;
  let dark: StoredFile;
  let background: StoredFile;
  let favicon: StoredFile;

  const file = (tenantId: string, id: string, sha256: string) =>
    app.query("SELECT * FROM public.tenant_brand_file($1, $2, $3)", [tenantId, id, sha256]);
  const served = (f: StoredFile, purpose: string) => [
    { key: `${tenant.id}/${purpose}/${f.id}.png`, content_type: "image/png", byte_size: 100, sha256: f.sha256 },
  ];

  beforeAll(async () => {
    tenant = d;
    light = await storedFile(tenant, "logo");
    dark = await storedFile(tenant, "logo");
    background = await storedFile(tenant, "login_background");
    favicon = await storedFile(tenant, "favicon");
  });

  it("answers nothing before a published version, and nothing for a draft's files", async () => {
    await newDraft(tenant, { logo_light_file_id: light.id, favicon_file_id: favicon.id });
    expect((await file(tenant.id, light.id, light.sha256)).rowCount).toBe(0);
    expect((await file(tenant.id, favicon.id, favicon.sha256)).rowCount).toBe(0);
    expect((await app.query("SELECT * FROM public.tenant_theme($1)", [tenant.id])).rowCount).toBe(0);
  });

  it("serves the published logos and favicon to prisma_app without a session, without the opt-in, and never the background", async () => {
    await db.query("DELETE FROM public.theme_versions WHERE tenant_id = $1", [tenant.id]);
    await publish(
      tenant,
      await newDraft(tenant, {
        preset_id: "bento",
        logo_light_file_id: light.id,
        logo_dark_file_id: dark.id,
        login_background_file_id: background.id,
        favicon_file_id: favicon.id,
        secondary_color: "#1f2a44",
      }),
    );
    expect((await file(tenant.id, light.id, light.sha256)).rows).toEqual(served(light, "logo"));
    expect((await file(tenant.id, dark.id, dark.sha256)).rows).toEqual(served(dark, "logo"));
    expect((await file(tenant.id, favicon.id, favicon.sha256)).rows).toEqual(served(favicon, "favicon"));
    expect((await file(tenant.id, background.id, background.sha256)).rowCount).toBe(0);
    const { rows: names } = await db.query<{ name: string }>("SELECT name FROM public.tenants WHERE id = $1", [tenant.id]);
    expect((await app.query("SELECT * FROM public.tenant_theme($1)", [tenant.id])).rows).toEqual([
      {
        preset_id: "bento",
        primary_color: null,
        secondary_color: "#1f2a44",
        font_id: null,
        tenant_name: names[0]!.name,
        logo_light_file_id: light.id,
        logo_light_sha256: light.sha256,
        logo_light_width: 10,
        logo_light_height: 10,
        logo_dark_file_id: dark.id,
        logo_dark_sha256: dark.sha256,
        logo_dark_width: 10,
        logo_dark_height: 10,
        favicon_file_id: favicon.id,
        favicon_sha256: favicon.sha256,
        // PR 7f-2: Glass's background; this version names none, and its preset is not Glass.
        glass_background_file_id: null,
        glass_background_sha256: null,
        // PR 7f-3: and its variant after it, null for the same reason.
        glass_variant: null,
      },
    ]);
  });

  it("answers nothing for another tenant, another hash, a file the version does not name or a suspended tenant", async () => {
    const other = await storedFile(tenant, "logo");
    // The session's tenant is another: the same file and hash read as nothing (the route answers its one 404).
    for (const someone of [a, b, c]) {
      expect((await file(someone.id, light.id, light.sha256)).rowCount).toBe(0);
      expect((await file(someone.id, favicon.id, favicon.sha256)).rowCount).toBe(0);
    }
    expect((await file(randomUUID(), light.id, light.sha256)).rowCount).toBe(0);
    expect((await file(tenant.id, light.id, randomBytes(32).toString("hex"))).rowCount).toBe(0);
    expect((await file(tenant.id, light.id, light.sha256.toUpperCase())).rowCount).toBe(0);
    expect((await file(tenant.id, other.id, other.sha256)).rowCount).toBe(0);
    await db.query("BEGIN");
    try {
      await db.query("UPDATE public.tenants SET suspended_at = now() WHERE id = $1", [tenant.id]);
      expect((await db.query("SELECT * FROM public.tenant_brand_file($1, $2, $3)", [tenant.id, light.id, light.sha256])).rowCount).toBe(0);
    } finally {
      await db.query("ROLLBACK");
    }
    expect((await file(tenant.id, light.id, light.sha256)).rowCount).toBe(1);
  });

  it("answers nothing for a retired version's file once another is published, and nothing after going back to Clean", async () => {
    const newer = await storedFile(tenant, "favicon");
    await publish(tenant, await newDraft(tenant, { favicon_file_id: newer.id }));
    expect((await file(tenant.id, favicon.id, favicon.sha256)).rowCount).toBe(0);
    expect((await file(tenant.id, light.id, light.sha256)).rowCount).toBe(0);
    expect((await file(tenant.id, newer.id, newer.sha256)).rows).toEqual(served(newer, "favicon"));
    const now = (await published(tenant.id))!;
    await committed(tenant.admin, async () => app.query("SELECT public.theme_reset($1)", [now.id]));
    expect((await file(tenant.id, newer.id, newer.sha256)).rowCount).toBe(0);
    expect((await app.query("SELECT * FROM public.tenant_theme($1)", [tenant.id])).rowCount).toBe(0);
  });

  it("restores a retired version with its favicon, and the audit entry carries it", async () => {
    const retired = (await versionsOf(tenant.id)).filter((v) => v.status === "retired").at(-1)!;
    expect(retired.favicon_file_id).not.toBeNull();
    const version = await committed(tenant.admin, async () =>
      (await app.query<{ v: number }>("SELECT public.theme_restore($1, NULL) AS v", [retired.id])).rows[0]!.v,
    );
    const now = (await published(tenant.id))!;
    expect(now.version).toBe(version);
    expect(now.favicon_file_id).toBe(retired.favicon_file_id);
    const entry = (await audits(tenant.id)).at(-1)!;
    expect(entry.diff.favicon).toEqual([null, retired.favicon_file_id]);
  });
});

describe("theme_versions: two inserts of one tenant at once (PR 7c, Stage 3)", () => {
  it("a draft saved while a restore is still open waits for it and takes the next number, not a duplicate", async () => {
    const second = new pg.Client({ connectionString: env.prismaAppDbUrl });
    await second.connect();
    try {
      // b starts with no version: earlier tests leave its draft.
      await db.query("DELETE FROM public.theme_versions WHERE tenant_id = $1", [b.id]);
      const first = await newDraft(b, { preset_id: "soft" });
      await publish(b, first);
      await publish(b, await newDraft(b, { preset_id: "midnight" }));
      const current = await published(b.id);
      // The restore inserts its copy and stays open.
      await app.query("BEGIN");
      await app.query("SELECT set_config('request.jwt.claims', $1, true)", [claimsOf(b.admin)]);
      const restored = (await app.query<{ v: number }>("SELECT public.theme_restore($1, $2) AS v", [first.id, current!.id])).rows[0]!.v;
      // Meanwhile another administrator saves a new draft: it waits for the restore.
      await second.query("BEGIN");
      await second.query("SELECT set_config('request.jwt.claims', $1, true)", [claimsOf(b.admin)]);
      const saving = second.query<Version>(INSERT_DRAFT, draftParams(b.id, { preset_id: "bento" }));
      const early = await Promise.race([
        saving.then(() => "answered", () => "refused"),
        new Promise((resolve) => setTimeout(() => resolve("waiting"), 500)),
      ]);
      expect(early).toBe("waiting");
      await app.query("COMMIT");
      const saved = (await saving).rows[0]!;
      await second.query("COMMIT");
      expect(saved.version).toBe(restored + 1);
      expect((await versionsOf(b.id)).map((v) => [v.version, v.status])).toEqual([
        [1, "retired"],
        [2, "retired"],
        [3, "published"],
        [4, "draft"],
      ]);
    } finally {
      await app.query("ROLLBACK");
      await second.query("ROLLBACK");
      await second.end();
      await db.query("DELETE FROM public.theme_versions WHERE tenant_id = $1", [b.id]);
    }
  });
});
