import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import pg from "pg";
import { integrationEnv } from "./helpers/env";
import { TestWorld, type TestTenant, type TestUser } from "./helpers/world";

/**
 * D18 (Phase 11, PR 7d-1): the brand values of a theme version against the local database (migration
 * 20270105000100), with the role that would break each rule.
 *
 * - TS and SQL compute the same contrast, bit for bit: the same 256 sRGB values (srgb-linear.ts and
 *   theme_srgb_linear()), the same luminance and ratio over a grid of colors on every preset's resting surfaces,
 *   the same surfaces (restingLight and theme_preset_light) and the same verdict (primaryPasses and
 *   theme_primary_ok). The fonts of the CHECK are BRAND_FONTS. Every primary suggestion passes in the database.
 * - A primary color under 3:1 is refused by the CHECK for prisma_app and for postgres, also when only the preset
 *   changes under it; and when the server's check is skipped, the person still reads the same plain text. The
 *   header color takes any color in the format; a color or a font outside the formats is refused.
 * - theme_discard_draft(): only the live draft as reviewed, of the session's tenant, with the key (edit) and AAL2;
 *   stamped, frozen afterwards, never restorable, and the one-draft slot is free again. Only prisma_app runs it, and
 *   the pure contrast functions.
 */

const env = integrationEnv();
process.env.DATABASE_URL = env.prismaAppDbUrl;

vi.mock("server-only", () => ({}));
vi.mock("@/lib/log/request-context", () => ({ requestContext: async () => ({ requestId: "req-theme-brand" }) }));
vi.mock("next/headers", () => ({ headers: async () => new Headers({ "user-agent": "vitest-brand-db", "x-forwarded-for": "203.0.113.83" }) }));
// Only to prove the database's own refusal: the server's check said yes to everything.
const skipServerCheck = { on: false };
vi.mock("@/lib/theme/brand", async () => {
  const actual = await vi.importActual<typeof import("@/lib/theme/brand")>("@/lib/theme/brand");
  return { ...actual, brandProblems: (...args: Parameters<typeof actual.brandProblems>) => (skipServerCheck.on ? [] : actual.brandProblems(...args)) };
});

const { SRGB_LINEAR } = await import("@/lib/theme/srgb-linear");
const { contrastRatio, luminance } = await import("@/lib/theme/contrast");
const { BRAND_FONTS, BRAND_HEX, primaryPasses, primarySuggestions, restingLight } = await import("@/lib/theme/brand");
const { PRESETS } = await import("@/lib/theme/presets");
const { PRESET_IDS } = await import("@/lib/theme/tokens");
const { saveThemeDraft } = await import("@/lib/theme/theme-admin");
const { messages } = await import("@/lib/i18n/es-MX");
const { prisma } = await import("@/lib/db/tenant-client");

const db = new pg.Client({ connectionString: env.dbUrl });
await db.connect();
// float8 as text in its shortest exact form: parsed in JS, the same double (this server's default rounds to 15 digits).
await db.query("SET extra_float_digits = 1");
const app = new pg.Client({ connectionString: env.prismaAppDbUrl });
await app.connect();
const world = new TestWorld(env, db);

let a: TestTenant;
let b: TestTenant;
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

type Failure = { code?: string; constraint?: string; message: string } | null;

/** The error of one statement, inside a savepoint so the transaction goes on. */
async function failure(client: pg.Client, sql: string, params: unknown[] = []): Promise<Failure> {
  await client.query("SAVEPOINT s");
  try {
    await client.query(sql, params);
    await client.query("RELEASE SAVEPOINT s");
    return null;
  } catch (error) {
    await client.query("ROLLBACK TO SAVEPOINT s");
    const e = error as { code?: string; constraint?: string; message: string };
    return { code: e.code, constraint: e.constraint, message: e.message };
  }
}

interface Version {
  id: string;
  version: number;
  status: string;
  updated_at: string;
  discarded_at: string | null;
  discarded_by: string | null;
}

const COLUMNS = "id::text, version, status, updated_at::text AS updated_at, discarded_at::text AS discarded_at, discarded_by::text AS discarded_by";
const INSERT = `INSERT INTO public.theme_versions (tenant_id, preset_id, primary_color, secondary_color, font_id)
  VALUES ($1, $2, $3, $4, $5) RETURNING ${COLUMNS}`;

interface Draft {
  preset?: string;
  primary?: string | null;
  secondary?: string | null;
  font?: string | null;
}

const params = (tenantId: string, d: Draft) => [tenantId, d.preset ?? "clean", d.primary ?? null, d.secondary ?? null, d.font ?? null];

async function newDraft(tenant: TestTenant, d: Draft = {}): Promise<Version> {
  return committed(tenant.admin, async () => (await app.query<Version>(INSERT, params(tenant.id, d))).rows[0]!);
}

const one = async (id: string): Promise<Version> =>
  (await db.query<Version>(`SELECT ${COLUMNS} FROM public.theme_versions WHERE id = $1`, [id])).rows[0]!;

async function publish(tenant: TestTenant, draft: Version): Promise<void> {
  const now = await one(draft.id);
  await committed(tenant.admin, async () => app.query("SELECT public.theme_publish($1, $2::timestamptz)", [draft.id, now.updated_at]));
}

const discard = (id: string, updatedAt: string): [string, unknown[]] => ["SELECT public.theme_discard_draft($1, $2::timestamptz) AS v", [id, updatedAt]];

/** A color with each channel at one of `steps` levels: steps³ colors. */
function grid(steps: number): string[] {
  const levels = Array.from({ length: steps }, (_, i) => Math.round((i * 255) / (steps - 1)).toString(16).padStart(2, "0"));
  return levels.flatMap((r) => levels.flatMap((g) => levels.map((b) => `#${r}${g}${b}`)));
}

beforeAll(async () => {
  a = await world.createTenant();
  b = await world.createTenant();
  for (const tenant of [a, b]) {
    await world.grantRoleTo(tenant.id, await world.createCustomRole(tenant.id, [["admin.manage_theme", "edit"]], "self"), tenant.admin.userId);
  }
  viewer = a.manager;
  await world.grantRoleTo(a.id, await world.createCustomRole(a.id, [["admin.manage_theme", "view"]], "self"), viewer.userId);
}, 180_000);

afterAll(async () => {
  try {
    await world.cleanup();
  } finally {
    await Promise.all([db.end(), app.end(), prisma.$disconnect()]);
  }
});

describe("the contrast, as TS and SQL compute it (D40, PR 7d)", () => {
  it("reads the same 256 sRGB values, bit for bit", async () => {
    const { rows } = await db.query<{ v: string }>("SELECT unnest(public.theme_srgb_linear())::text AS v");
    expect(rows).toHaveLength(256);
    rows.forEach(({ v }, i) => expect(Object.is(Number(v), SRGB_LINEAR[i]), `channel ${i}`).toBe(true));
  });

  it("gives the same luminance and ratio over a grid of colors on every preset's resting surfaces", async () => {
    const colors = grid(9);
    const surfaces = [...new Set(PRESET_IDS.flatMap((id) => restingLight(PRESETS[id])))];
    const { rows } = await db.query<{ c: string; bg: string; l: string; r: string }>(
      `SELECT c, bg, public.theme_luminance(c)::text AS l, public.theme_contrast(c, bg)::text AS r
         FROM unnest($1::text[]) c CROSS JOIN unnest($2::text[]) bg`,
      [colors, surfaces],
    );
    expect(rows).toHaveLength(colors.length * surfaces.length);
    const mismatches = rows.filter(({ c, bg, l, r }) => !Object.is(Number(l), luminance(c)) || !Object.is(Number(r), contrastRatio(c, bg)));
    expect(mismatches).toEqual([]);
  });

  it("rests the primary color on the same surfaces, and gives the same verdict for every preset", async () => {
    for (const id of PRESET_IDS) {
      const { rows } = await db.query<{ s: string[] }>("SELECT public.theme_preset_light($1) AS s", [id]);
      expect(rows[0]!.s, id).toEqual(restingLight(PRESETS[id]));
    }
    expect((await db.query("SELECT public.theme_preset_light('neon') AS s")).rows[0].s).toBeNull();
    const colors = grid(16);
    const { rows } = await db.query<{ p: string; c: string; ok: boolean }>(
      `SELECT p, c, public.theme_primary_ok(p, c) AS ok FROM unnest($1::text[]) p CROSS JOIN unnest($2::text[]) c`,
      [[...PRESET_IDS], colors],
    );
    const mismatches = rows.filter(({ p, c, ok }) => ok !== primaryPasses(PRESETS[p as (typeof PRESET_IDS)[number]], c));
    expect(mismatches).toEqual([]);
    // The grid holds both answers for every preset: the test can tell them apart.
    for (const id of PRESET_IDS) expect(new Set(rows.filter((r) => r.p === id).map((r) => r.ok)), id).toEqual(new Set([true, false]));
  });

  it("takes every primary suggestion of every preset, and exactly the fonts of BRAND_FONTS", async () => {
    for (const id of PRESET_IDS) {
      for (const s of primarySuggestions(PRESETS[id])) {
        expect((await db.query("SELECT public.theme_primary_ok($1, $2) AS ok", [id, s.hex])).rows[0].ok, `${id} ${s.id}`).toBe(true);
      }
    }
    const { rows } = await db.query<{ def: string }>(
      "SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conname = 'theme_versions_font_check'",
    );
    expect([...rows[0]!.def.matchAll(/'([a-z0-9-]+)'/g)].map((m) => m[1]).sort()).toEqual([...BRAND_FONTS].sort());
  });
});

describe("the brand values in theme_versions (D18, PR 7d)", () => {
  it("refuses a primary color under 3:1, for prisma_app and postgres, and when only the preset changes under it", async () => {
    const low = "#ffffff";
    for (const client of [app, db]) {
      const refused = await asUser(client, a.admin, async () => failure(client, INSERT, params(a.id, { preset: "soft", primary: low })));
      expect(refused, client === app ? "prisma_app" : "postgres").toMatchObject({ code: "23514", constraint: "theme_versions_primary_contrast" });
    }
    // A gray that passes on one preset and not on another.
    const levels = Array.from({ length: 256 }, (_, v) => `#${v.toString(16).padStart(2, "0").repeat(3)}`);
    const pair = levels
      .map((color) => ({ color, from: PRESET_IDS.find((id) => primaryPasses(PRESETS[id], color)), to: PRESET_IDS.find((id) => !primaryPasses(PRESETS[id], color)) }))
      .find((p) => p.from && p.to)!;
    expect(pair).toBeDefined();
    const draft = await newDraft(a, { preset: pair.from, primary: pair.color });
    await asUser(app, a.admin, async () =>
      expect(await failure(app, "UPDATE public.theme_versions SET preset_id = $2 WHERE id = $1", [draft.id, pair.to])).toMatchObject({
        code: "23514",
        constraint: "theme_versions_primary_contrast",
      }),
    );
    // Discarded, its slot is free for the next tests.
    await committed(a.admin, async () => app.query(...discard(draft.id, draft.updated_at)));
  });

  it("takes any header color in the format, and refuses colors and fonts outside the formats", async () => {
    await asUser(app, a.admin, async () => {
      expect(await failure(app, INSERT, params(a.id, { secondary: "#ffffff" }))).toBeNull();
    });
    // A malformed primary color breaks both of its CHECKs (no luminance, so no 3:1); Postgres names the first by name.
    const primary = ["theme_versions_primary_contrast", "theme_versions_primary_format"];
    const refusals: [Draft, string[]][] = [
      [{ primary: "#1D4ED8" }, primary],
      [{ primary: "#14d" }, primary],
      [{ secondary: "navy" }, ["theme_versions_secondary_format"]],
      [{ secondary: "#1f2a44;x" }, ["theme_versions_secondary_format"]],
      [{ font: "source-serif-4" }, ["theme_versions_font_check"]],
      [{ font: "comic-sans" }, ["theme_versions_font_check"]],
    ];
    for (const [d, constraints] of refusals) {
      const refused = await asUser(app, a.admin, async () => failure(app, INSERT, params(a.id, d)));
      expect(refused?.code, JSON.stringify(d)).toBe("23514");
      expect(constraints, JSON.stringify(d)).toContain(refused?.constraint);
    }
    // The format CHECK holds on its own: the same pattern as the header color's, and as BRAND_HEX, the one regex of
    // the form, the action's zod and the reads.
    const { rows: formats } = await db.query<{ conname: string; def: string }>(
      `SELECT conname, pg_get_constraintdef(oid) AS def FROM pg_constraint
        WHERE conname IN ('theme_versions_primary_format', 'theme_versions_secondary_format') ORDER BY conname`,
    );
    expect(formats.map((f) => f.def.replaceAll(/primary_color|secondary_color/g, "color"))).toEqual([
      `CHECK (((color IS NULL) OR (color ~ '${BRAND_HEX.source}'::text)))`,
      `CHECK (((color IS NULL) OR (color ~ '${BRAND_HEX.source}'::text)))`,
    ]);
  });

  it("says the same plain text when the server's check is skipped and the database refuses", async () => {
    skipServerCheck.on = true;
    try {
      const written = await saveThemeDraft(
        { userId: a.admin.authId, tenantId: a.id, aal: "aal2" },
        { draft: null, presetId: "clean", loginBrand: false, glassVariant: "panel", primary: "#ffffff", secondary: null, font: null },
      );
      expect(written).toEqual({ success: false, error: `${messages.themeManager.errors.primaryLow} Código: req-theme-brand` });
    } finally {
      skipServerCheck.on = false;
    }
    expect((await db.query("SELECT count(*)::int AS n FROM public.theme_versions WHERE tenant_id = $1 AND status = 'draft'", [a.id])).rows[0].n).toBe(0);
  });
});

describe("theme_discard_draft (D18, PR 7d)", () => {
  it("refuses everything but the live draft as reviewed, with the key (edit) and AAL2, of the session's tenant", async () => {
    const first = await newDraft(a, { preset: "glass" });
    await publish(a, first);
    const second = await newDraft(a, { preset: "soft" });
    await publish(a, second);
    const draft = await newDraft(a, { preset: "bento" });
    const sql = discard(draft.id, draft.updated_at)[0];
    const cases: [string, TestUser | null, unknown[], "aal1" | "aal2", string][] = [
      ["the published version", a.admin, [second.id, second.updated_at], "aal2", "theme.not_draft"],
      ["a retired version", a.admin, [first.id, first.updated_at], "aal2", "theme.not_draft"],
      ["a missing one", a.admin, [randomUUID(), draft.updated_at], "aal2", "theme.not_draft"],
      ["another tenant's draft", b.admin, [draft.id, draft.updated_at], "aal2", "theme.not_draft"],
      ["a stale draft", a.admin, [draft.id, "2026-12-19 00:00:00+00"], "aal2", "theme.draft_changed"],
      ["no session", null, [draft.id, draft.updated_at], "aal2", "theme.no_session"],
      ["view only", viewer, [draft.id, draft.updated_at], "aal2", "theme.not_allowed"],
      ["AAL1", a.admin, [draft.id, draft.updated_at], "aal1", "theme.aal2_required"],
    ];
    for (const [name, user, args, aal, code] of cases) {
      expect((await asUser(app, user, async () => failure(app, sql, args), aal))?.message, name).toBe(code);
    }
    expect((await one(draft.id)).status).toBe("draft");
    // prisma_app never writes the status itself (column privileges): only the function does.
    await asUser(app, a.admin, async () =>
      expect((await failure(app, "UPDATE public.theme_versions SET status = 'discarded' WHERE id = $1", [draft.id]))?.code).toBe("42501"),
    );
  });

  it("stamps the draft, freezes it, keeps it out of restore, and frees the slot for a new draft", async () => {
    const draft = (await db.query<Version>(`SELECT ${COLUMNS} FROM public.theme_versions WHERE tenant_id = $1 AND status = 'draft'`, [a.id])).rows[0]!;
    const version = await committed(a.admin, async () => (await app.query<{ v: number }>(...discard(draft.id, draft.updated_at))).rows[0]!.v);
    expect(version).toBe(draft.version);
    const after = await one(draft.id);
    expect(after).toMatchObject({ status: "discarded", discarded_by: a.admin.userId });
    expect(after.discarded_at).not.toBeNull();
    const { rows: entries } = await db.query(
      `SELECT user_id::text, diff FROM public.audit_logs WHERE tenant_id = $1 AND action = 'THEME_UPDATED' AND entity_id = $2`,
      [a.id, draft.id],
    );
    expect(entries.at(-1)).toMatchObject({ user_id: a.admin.userId, diff: { action: "discard_draft", version: draft.version, preset: ["bento", "soft"] } });
    await asUser(db, null, async () => {
      for (const change of ["preset_id = 'clean'", "status = 'draft', discarded_at = NULL, discarded_by = NULL", "primary_color = '#1d4ed8'"]) {
        expect((await failure(db, `UPDATE public.theme_versions SET ${change} WHERE id = $1`, [draft.id]))?.message, change).toBe("theme.not_draft");
      }
    });
    const published = (await db.query<{ id: string }>("SELECT id::text FROM public.theme_versions WHERE tenant_id = $1 AND status = 'published'", [a.id])).rows[0]!;
    expect(
      (await asUser(app, a.admin, async () => failure(app, "SELECT public.theme_restore($1, $2)", [draft.id, published.id])))?.message,
    ).toBe("theme.not_restorable");
    expect((await newDraft(a, { preset: "midnight" })).status).toBe("draft");
  });

  it("only prisma_app runs it and the pure contrast functions", async () => {
    const fns = [
      "public.theme_discard_draft(uuid, timestamptz)",
      "public.theme_srgb_linear()",
      "public.theme_luminance(text)",
      "public.theme_contrast(text, text)",
      "public.theme_preset_light(text)",
      "public.theme_primary_ok(text, text)",
    ];
    for (const fn of fns) {
      const { rows } = await db.query<{ role: string; ok: boolean }>(
        `SELECT r AS role, has_function_privilege(r, $1, 'EXECUTE') AS ok
           FROM unnest(ARRAY['anon', 'authenticated', 'service_role', 'worker_app', 'prisma_app']) r`,
        [fn],
      );
      expect(Object.fromEntries(rows.map((r) => [r.role, r.ok])), fn).toEqual({
        anon: false,
        authenticated: false,
        service_role: false,
        worker_app: false,
        prisma_app: true,
      });
    }
  });
});
