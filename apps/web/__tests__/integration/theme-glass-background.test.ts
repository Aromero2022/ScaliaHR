import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createHash, randomBytes, randomInt, randomUUID } from "node:crypto";
import pg from "pg";
import sharp from "sharp";
import type { SupabaseClient } from "@supabase/supabase-js";
import { createObjectStore, storageConfigFromEnv } from "@scaliahr/storage";
import { integrationEnv } from "./helpers/env";
import { TestWorld, type TestTenant, type TestUser } from "./helpers/world";

/**
 * D18, D40, D75 (Phase 11, PR 7f-2): Glass's background, against the local database and Storage (the user's
 * decisions 7 and 8 of 2026-12-24 and their answer 1 on this PR).
 * - The space `glass_background` of PUT /api/theme/images/<space> and «Quitar»: the image is checked and
 *   re-encoded as every image of the theme, goes into the draft of any preset and is audited; another tenant's
 *   draft, AAL1, view only, no key and no session are refused, and so are bytes of another type, a file past
 *   4 MB or 3840 × 2160 px and a dangerous SVG, all writing nothing.
 * - The image travels with the draft and the versions, whatever their preset, and a published version never
 *   changes.
 * - GET /api/brand/<id>/<sha256> serves it to any session of the tenant (AAL1 or AAL2) only while the published
 *   preset is Glass. Every other case answers the 404 of a file that does not exist: the same status, headers and
 *   empty body, the same statements sent to the database (named here: the limiter's and one tenant_brand_file;
 *   without a session the limiter's alone, whatever the file) and no read of the bucket (counted here), so the
 *   answer does not say whether a company keeps an image.
 * The images are generated with random colors on each run.
 */

const env = integrationEnv();
process.env.DATABASE_URL = env.prismaAppDbUrl;
process.env.STORAGE_LINK_SECRET = randomBytes(32).toString("base64url");

// Every read of the bucket by the app's code, counted: a refusal of /api/brand makes none.
const bucket = vi.hoisted(() => ({ reads: 0 }));
vi.mock("@scaliahr/storage", async () => {
  const actual = await vi.importActual<typeof import("@scaliahr/storage")>("@scaliahr/storage");
  return {
    ...actual,
    createObjectStore: (...args: Parameters<typeof actual.createObjectStore>) => {
      const real = actual.createObjectStore(...args);
      return {
        ...real,
        getBytes: async (...get: Parameters<typeof real.getBytes>) => {
          bucket.reads++;
          return real.getBytes(...get);
        },
      };
    },
  };
});
// Every statement the app's code sends through its database client (prisma_app's: the one the route and what it
// calls use), by the function it calls or, for a call on a model, by its model and method: a refusal of /api/brand
// sends what a file that does not exist sends, and nothing else.
const database = vi.hoisted(() => ({ statements: [] as string[] }));
vi.mock("@/lib/db/tenant-client", async () => {
  const actual = await vi.importActual<typeof import("@/lib/db/tenant-client")>("@/lib/db/tenant-client");
  const named = (first: unknown) => {
    const sql = Array.isArray(first) ? first.join("?") : String((first as { sql?: unknown } | null)?.sql ?? first);
    return /public\.(\w+)\(/.exec(sql)?.[1] ?? sql.trim().slice(0, 40);
  };
  const RAW = new Set<PropertyKey>(["$queryRaw", "$executeRaw", "$queryRawUnsafe", "$executeRawUnsafe"]);
  const prisma = new Proxy(actual.prisma, {
    get(target, property) {
      const value: unknown = Reflect.get(target, property, target);
      // A model (prisma.stored_files, say): each of its calls is a statement too.
      if (typeof value === "object" && value !== null && typeof property === "string" && !/^[$_]/.test(property)) {
        return new Proxy(value, {
          get(model, method) {
            const member: unknown = Reflect.get(model, method, model);
            if (typeof member !== "function") return member;
            return (...args: unknown[]) => {
              database.statements.push(`${property}.${String(method)}`);
              return (member as (...a: unknown[]) => unknown).apply(model, args);
            };
          },
        });
      }
      if (typeof value !== "function") return value;
      const call = value as (...args: unknown[]) => unknown;
      if (!RAW.has(property) && property !== "$transaction") return call.bind(target);
      return (...args: unknown[]) => {
        database.statements.push(property === "$transaction" ? "transaction" : named(args[0]));
        return call.apply(target, args);
      };
    },
  });
  return { ...actual, prisma };
});

const mockGetClaims = vi.fn();
const session: { client: SupabaseClient | null } = { client: null };
vi.mock("server-only", () => ({}));
vi.mock("@/lib/supabase/claims", () => ({ getClaims: (...args: unknown[]) => mockGetClaims(...args) }));
vi.mock("@/lib/supabase/server", () => ({ createClient: async () => session.client }));
vi.mock("@/lib/log/request-context", () => ({ requestContext: async () => ({ requestId: "req-glass-background" }) }));
vi.mock("next/headers", () => ({ headers: async () => new Headers({ "user-agent": "vitest-glass-background", "x-forwarded-for": "203.0.113.91" }) }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn(), revalidateTag: vi.fn(), unstable_cache: (fn: (...a: unknown[]) => unknown) => fn }));
vi.mock("react", async () => {
  const actual = await vi.importActual<typeof import("react")>("react");
  return { ...actual, cache: (fn: (...a: unknown[]) => unknown) => fn };
});

const { PUT } = await import("@/app/api/theme/images/[space]/route");
const { GET } = await import("@/app/api/brand/[fileId]/[sha256]/route");
const actions = await import("@/app/(protected)/admin-center/theme/actions");
const { getGlassBackground } = await import("@/lib/theme/glass-background");
const { readTenantTheme } = await import("@/lib/theme/get-tenant-theme");
const { asSession } = await import("@/lib/workflows/engine");
const { NO_BRAND } = await import("@/lib/theme/brand");
const { messages } = await import("@/lib/i18n/es-MX");
const { prisma } = await import("@/lib/db/tenant-client");

const t = messages.themeManager;
const ie = t.imageErrors;
// PR 7g-1: with this space's own limit, as the person reads it.
const TOO_LARGE = "La imagen pesa más de 4 MB, lo máximo en este espacio. Sube una más pequeña o con menos detalle.";
const TOO_MANY_PIXELS = "La imagen mide más de 3840 × 2160 px, lo máximo en este espacio. Achícala y vuelve a subirla.";
const HOST = "acme.scalia.test";
const SPACE = "glass_background";

const db = new pg.Client({ connectionString: env.dbUrl });
await db.connect();
const world = new TestWorld(env, db);
// The store this file reads with: made before the counter matters, and its reads are taken out of each count.
const store = createObjectStore(storageConfigFromEnv(process.env));

let a: TestTenant;
let b: TestTenant;
let editorA: TestUser;
let editorB: TestUser;
let viewer: TestUser;
let noKey: TestUser;

function signIn(tenant: TestTenant, user: TestUser, aal: "aal1" | "aal2" = "aal2") {
  session.client = user.client;
  mockGetClaims.mockResolvedValue({ userId: user.authId, email: user.email, tenantId: tenant.id, appRole: null, aal });
}

/** A PNG of a random color, made on this run. */
async function png(width = randomInt(320, 1280), height = randomInt(200, 720)): Promise<Uint8Array> {
  const background = { r: randomInt(0, 256), g: randomInt(0, 256), b: randomInt(0, 256), alpha: 1 };
  return new Uint8Array(await sharp({ create: { width, height, channels: 4, background } }).png().toBuffer());
}

interface Put {
  space?: string;
  query?: string;
  body: Uint8Array;
  headers?: Record<string, string | null>;
}

/** The upload as the browser sends it from the editor, with each header replaceable (null leaves it out). */
async function put({ space = SPACE, query = "", body, headers = {} }: Put): Promise<{ status: number; body: Record<string, unknown> }> {
  const base: Record<string, string | null> = {
    host: HOST,
    origin: `https://${HOST}`,
    "sec-fetch-site": "same-origin",
    "content-type": "image/png",
    "content-length": String(body.byteLength),
    ...headers,
  };
  const sent = new Headers();
  for (const [name, value] of Object.entries(base)) if (value !== null) sent.set(name, value);
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(body);
      controller.close();
    },
  });
  const request = new Request(`https://${HOST}/api/theme/images/${space}${query}`, { method: "PUT", headers: sent, body: stream, duplex: "half" } as RequestInit);
  const response = await PUT(request, { params: Promise.resolve({ space }) });
  return { status: response.status, body: (await response.json()) as Record<string, unknown> };
}

interface Uploaded {
  draft: { id: string; updatedAt: string; version: number };
  image: { fileId: string; sha256: string; width: number; height: number; url: string };
  message: string;
}

const refQuery = (draft: { id: string; updatedAt: string }) => `?${new URLSearchParams({ draft: draft.id, updatedAt: draft.updatedAt }).toString()}`;
const refOf = (draft: { id: string; updatedAt: string }) => ({ id: draft.id, updatedAt: draft.updatedAt });

interface VersionRow {
  id: string;
  version: number;
  status: string;
  preset_id: string;
  updated_at: string;
  glass_background_file_id: string | null;
  glass_variant: string;
  login_background_file_id: string | null;
  logo_light_file_id: string | null;
}

async function versions(tenantId: string): Promise<VersionRow[]> {
  return (
    await db.query<VersionRow>(
      `SELECT id::text, version, status, preset_id, updated_at::text, glass_background_file_id::text, glass_variant,
              login_background_file_id::text, logo_light_file_id::text
         FROM public.theme_versions WHERE tenant_id = $1 ORDER BY version`,
      [tenantId],
    )
  ).rows;
}

const draftOf = async (tenantId: string) => (await versions(tenantId)).find((v) => v.status === "draft") ?? null;
const publishedOf = async (tenantId: string) => (await versions(tenantId)).find((v) => v.status === "published") ?? null;

interface FileRow {
  id: string;
  key: string;
  purpose: string;
  content_type: string;
  byte_size: number;
  width: number;
  height: number;
  sha256: string;
  deleted_at: string | null;
  source_file_id: string | null;
}

async function files(tenantId: string): Promise<FileRow[]> {
  return (
    await db.query<FileRow>(
      `SELECT id::text, key, purpose, content_type, byte_size, width, height, sha256, deleted_at::text, source_file_id::text
         FROM public.stored_files WHERE tenant_id = $1 ORDER BY created_at, id`,
      [tenantId],
    )
  ).rows;
}

async function audits(tenantId: string): Promise<{ entity_id: string; diff: Record<string, unknown> }[]> {
  return (
    await db.query(`SELECT entity_id, diff FROM public.audit_logs WHERE tenant_id = $1 AND action = 'THEME_UPDATED' ORDER BY created_at, id`, [tenantId])
  ).rows;
}

/** A fresh theme_upload bucket (10 uploads in 5 minutes per person): a case that sends more asks for it between its groups. */
const freshUploads = () => db.query("DELETE FROM public.rate_limits WHERE action = 'theme_upload'");

/** What a refused request must leave as it was. */
async function snapshot(tenantId: string) {
  return { versions: await versions(tenantId), files: await files(tenantId), audits: (await audits(tenantId)).length };
}

/** Saves the form as the editor does: the draft named (or none), with this preset and the preset's own brand. */
async function save(presetId: "clean" | "soft" | "glass" | "midnight" | "editorial" | "bento", draft: { id: string; updatedAt: string } | null) {
  expect(await actions.saveThemeDraftAction({ draft, presetId, loginBrand: false, glassVariant: "panel", ...NO_BRAND })).toMatchObject({ success: true });
  return (await draftOf(a.id))!;
}

async function publishDraft(): Promise<VersionRow> {
  const draft = (await draftOf(a.id))!;
  expect(await actions.publishThemeAction({ id: draft.id, updatedAt: draft.updated_at })).toMatchObject({ success: true });
  return (await publishedOf(a.id))!;
}

interface Answer {
  status: number;
  headers: Record<string, string>;
  body: string;
  /** The bucket reads the request made. */
  reads: number;
  /** The statements the request sent to the database, by the function each calls. */
  statements: string[];
}

async function brand(fileId: string, hash: string): Promise<Answer & { bytes: Uint8Array }> {
  const request = new Request(new URL(`/api/brand/${fileId}/${hash}`, "http://localhost:3000"), { headers: { "sec-fetch-site": "same-origin" } });
  const before = bucket.reads;
  const sent = database.statements.length;
  const response = await GET(request, { params: Promise.resolve({ fileId, sha256: hash }) });
  const bytes = new Uint8Array(await response.arrayBuffer());
  return {
    status: response.status,
    headers: Object.fromEntries(response.headers),
    body: new TextDecoder().decode(response.status === 200 ? new Uint8Array() : bytes),
    reads: bucket.reads - before,
    statements: database.statements.slice(sent),
    bytes,
  };
}

/** The 404 of a file that does not exist, for the session that asks; every refusal must equal it, header by header. */
async function missing(): Promise<Answer> {
  const { bytes: _bytes, ...answer } = await brand(randomUUID(), randomBytes(32).toString("hex"));
  // The limiter's token and, with a session, the one query that finds no row; without one, the limiter's alone.
  const statements = (await mockGetClaims()) ? ["rate_limit_consume", "tenant_brand_file"] : ["rate_limit_consume"];
  expect(answer).toEqual({ status: 404, headers: { "cache-control": "private, no-store" }, body: "", reads: 0, statements });
  return answer;
}

async function expectRefused(image: { fileId: string; sha256: string }, why: string) {
  const reference = await missing();
  const { bytes: _bytes, ...answer } = await brand(image.fileId, image.sha256);
  expect(answer, why).toEqual(reference);
}

async function expectServed(image: { fileId: string; sha256: string }, why: string, tenant: TestTenant = a) {
  const row = (await files(tenant.id)).find((f) => f.id === image.fileId)!;
  const answer = await brand(image.fileId, image.sha256);
  expect(answer.status, why).toBe(200);
  expect(createHash("sha256").update(answer.bytes).digest("hex"), why).toBe(image.sha256);
  expect(answer.headers, why).toEqual({
    "cache-control": "private, max-age=31536000, immutable",
    "content-type": row.content_type,
    "content-length": String(row.byte_size),
    "content-disposition": "inline",
    "x-content-type-options": "nosniff",
    "cross-origin-resource-policy": "same-origin",
    "content-security-policy": "default-src 'none'; sandbox",
  });
  // The one read of the bucket is for a file that is served, after the same two statements as a refusal.
  expect(answer.reads, why).toBe(1);
  expect(answer.statements, why).toEqual(["rate_limit_consume", "tenant_brand_file"]);
}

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
  await world.grantRoleTo(a.id, await role(a, [["admin.manage_theme", "edit"]]), editorA.userId);
  editorB = await world.addMember(b.id, "employee");
  await world.grantRoleTo(b.id, await role(b, [["admin.manage_theme", "edit"]]), editorB.userId);
  viewer = await world.addMember(a.id, "employee");
  await world.grantRoleTo(a.id, await role(a, [["admin.manage_theme", "view"]]), viewer.userId);
  noKey = await world.addMember(a.id, "employee");
  await world.grantRoleTo(a.id, await role(a, [["admin_center.access", "view"], ["admin.manage_notifications", "edit"]]), noKey.userId);
}, 180_000);

beforeEach(async () => {
  // Each case starts with fresh buckets of the limiters it spends, and without a theme.
  await db.query("DELETE FROM public.rate_limits WHERE action IN ('theme_upload', 'brand_read')");
  for (const tenant of [a, b]) {
    // The superuser's cleanup between cases: the app never deletes a version (soft delete only).
    await db.query("DELETE FROM public.audit_logs WHERE tenant_id = $1 AND action = 'THEME_UPDATED'", [tenant.id]);
    await db.query("DELETE FROM public.theme_versions WHERE tenant_id = $1", [tenant.id]);
  }
});

afterAll(async () => {
  try {
    for (const tenant of [a, b]) for (const file of await files(tenant.id)) await store.delete(file.key);
    await world.cleanup();
  } finally {
    await Promise.all([db.end(), prisma.$disconnect()]);
  }
});

describe("Glass's background in the draft: PUT /api/theme/images/glass_background and «Quitar» (D18, PR 7f-2)", () => {
  it("stores the image re-encoded and without its metadata in the draft of any preset, with its audit entry and no email copy", async () => {
    signIn(a, editorA);
    const soft = await save("soft", null);
    const before = new Set((await files(a.id)).map((f) => f.id));
    const original = new Uint8Array(
      await sharp({ create: { width: 1600, height: 900, channels: 3, background: { r: randomInt(0, 256), g: randomInt(0, 256), b: randomInt(0, 256) } } })
        .withExif({ IFD0: { Copyright: "a photographer", ImageDescription: "taken somewhere" } })
        .png()
        .toBuffer(),
    );
    expect((await sharp(original).metadata()).exif).toBeDefined();

    const res = await put({ query: refQuery(refOf({ id: soft.id, updatedAt: soft.updated_at })), body: original });
    expect(res.status).toBe(200);
    const data = res.body.data as Uploaded;
    const draft = (await draftOf(a.id))!;
    // The preset stays: the space is there with any style, and the image waits for Glass.
    expect(draft).toMatchObject({ id: soft.id, preset_id: "soft", updated_at: data.draft.updatedAt, glass_background_file_id: data.image.fileId });
    expect(data.image).toMatchObject({ width: 1600, height: 900 });
    // The draft's image is shown in «Tema» with a link signed for this session (/api/files), never /api/brand.
    expect(data.image.url).toMatch(new RegExp(`^/api/files/${data.image.fileId}\\?e=\\d+&s=`));
    expect(data.message).toBe(`Guardamos el fondo de Glass en el borrador ${draft.version}.`);
    expect(data.message).toBe(t.images.uploaded(t.images.spaces.glass_background.label, draft.version));

    const written = (await files(a.id)).filter((f) => !before.has(f.id));
    // One row: the purpose glass_background, and no copy for the emails (only the logo for light backgrounds has one).
    expect(written).toEqual([expect.objectContaining({ id: data.image.fileId, purpose: "glass_background", content_type: "image/png", width: 1600, height: 900, deleted_at: null, source_file_id: null })]);
    // In the tenant's own prefix of the private bucket, under its purpose.
    expect(written[0]!.key).toBe(`${a.id}/glass_background/${data.image.fileId}.png`);
    const stored = await store.getBytes(written[0]!.key);
    expect(stored).not.toBeNull();
    expect(createHash("sha256").update(stored!).digest("hex")).toBe(written[0]!.sha256);
    // Re-encoded: other bytes than the upload's, and nothing of its metadata.
    expect(written[0]!.sha256).not.toBe(createHash("sha256").update(original).digest("hex"));
    const meta = await sharp(stored!).metadata();
    expect(meta).toMatchObject({ format: "png", width: 1600, height: 900 });
    expect(meta.exif).toBeUndefined();
    expect(Buffer.from(stored!).includes("photographer")).toBe(false);

    const entries = await audits(a.id);
    expect(entries.at(-1)!.entity_id).toBe(draft.id);
    expect(entries.at(-1)!.diff).toMatchObject({
      action: "save_draft",
      preset: ["soft", "soft"],
      glass_background: [null, data.image.fileId],
      login_background: [null, null],
      image: { space: "glass_background", before: null, after: { id: data.image.fileId, sha256: data.image.sha256 }, before_deleted: false },
    });
  });

  it("takes an image of 3840 × 2160 px and a WebP as they are, and starts the draft when there is none", async () => {
    signIn(a, editorA);
    const full = await put({ body: await png(3840, 2160) });
    expect(full.status).toBe(200);
    const first = full.body.data as Uploaded;
    expect(first.image).toMatchObject({ width: 3840, height: 2160 });
    expect(await draftOf(a.id)).toMatchObject({ id: first.draft.id, preset_id: "clean", glass_background_file_id: first.image.fileId });

    const webp = new Uint8Array(await sharp(await png(800, 450)).webp({ quality: 80 }).toBuffer());
    const second = await put({ query: refQuery(first.draft), body: webp, headers: { "content-type": "image/webp" } });
    expect(second.status).toBe(200);
    const replaced = second.body.data as Uploaded;
    const rows = await files(a.id);
    expect(rows.find((f) => f.id === replaced.image.fileId)).toMatchObject({ purpose: "glass_background", content_type: "image/webp", width: 800, height: 450, deleted_at: null });
    // The replaced image was the draft's alone: it is soft-deleted, never erased.
    expect(rows.find((f) => f.id === first.image.fileId)!.deleted_at).not.toBeNull();
    expect((await audits(a.id)).at(-1)!.diff).toMatchObject({
      glass_background: [first.image.fileId, replaced.image.fileId],
      image: { space: "glass_background", before: { id: first.image.fileId, sha256: first.image.sha256 }, before_deleted: true },
    });
  });

  it("refuses another tenant's draft, a session without AAL2, with view only, without the key and no session, writing nothing", async () => {
    signIn(a, editorA);
    const mine = (await put({ body: await png() })).body.data as Uploaded;
    const before = await snapshot(a.id);

    // Another tenant: its administrator names a's draft. Nothing of a changes, and b gets no draft and no file row.
    signIn(b, editorB);
    const foreign = await put({ query: refQuery(mine.draft), body: await png() });
    expect(foreign.status).toBe(409);
    expect(foreign.body).toMatchObject({ success: false, stale: true });
    expect(await versions(b.id)).toEqual([]);
    expect(await files(b.id)).toEqual([]);
    expect(await actions.removeThemeImageAction({ draft: refOf(mine.draft), space: SPACE })).toMatchObject({ success: false, stale: true });

    signIn(a, editorA, "aal1");
    expect(await put({ query: refQuery(mine.draft), body: await png() })).toMatchObject({ status: 403, body: { success: false, error: t.errors.needsMfa } });
    expect(await actions.removeThemeImageAction({ draft: refOf(mine.draft), space: SPACE })).toEqual({ success: false, error: t.errors.needsMfa });
    signIn(a, viewer);
    expect(await put({ query: refQuery(mine.draft), body: await png() })).toMatchObject({ status: 403, body: { success: false, error: t.errors.noPermission } });
    expect(await actions.removeThemeImageAction({ draft: refOf(mine.draft), space: SPACE })).toEqual({ success: false, error: t.errors.noPermission });
    signIn(a, noKey);
    expect(await put({ query: refQuery(mine.draft), body: await png() })).toMatchObject({ status: 403, body: { success: false, error: t.errors.noPermission } });
    expect(await actions.removeThemeImageAction({ draft: refOf(mine.draft), space: SPACE })).toEqual({ success: false, error: t.errors.noPermission });
    mockGetClaims.mockResolvedValue(null);
    expect(await put({ query: refQuery(mine.draft), body: await png() })).toMatchObject({ status: 401, body: { success: false, error: t.errors.noSession } });
    expect(await actions.removeThemeImageAction({ draft: refOf(mine.draft), space: SPACE })).toEqual({ success: false, error: t.errors.noSession });

    expect(await snapshot(a.id)).toEqual(before);
  });

  it("the database itself refuses the write at AAL1, without the key and from another tenant, and takes it from the editor at AAL2", async () => {
    signIn(a, editorA);
    const mine = (await put({ body: await png() })).body.data as Uploaded;
    const before = await snapshot(a.id);
    // A session at AAL1 carries no `aal` claim to the database (SessionScope names only "aal2").
    const clear = (tenant: TestTenant, user: TestUser, aal: "aal1" | "aal2") =>
      asSession({ userId: user.authId, tenantId: tenant.id, ...(aal === "aal2" ? { aal } : {}) }, (tx) =>
        tx.$executeRaw`UPDATE public.theme_versions SET glass_background_file_id = NULL WHERE id = ${mine.draft.id}::uuid`,
      );
    // The row is not theirs to change (RLS): no row is touched, whatever the app's code did before.
    expect(await clear(a, editorA, "aal1")).toBe(0);
    expect(await clear(a, viewer, "aal2")).toBe(0);
    expect(await clear(a, noKey, "aal2")).toBe(0);
    expect(await clear(b, editorB, "aal2")).toBe(0);
    expect(await snapshot(a.id)).toEqual(before);
    expect(await clear(a, editorA, "aal2")).toBe(1);
    expect((await draftOf(a.id))!.glass_background_file_id).toBeNull();
  });

  it("refuses bytes of another type, a file past 4 MB or past 3840 × 2160 px and a dangerous SVG, with the plain message and writing nothing", async () => {
    signIn(a, editorA);
    const before = await snapshot(a.id);
    // The type is read from the bytes, never from the header or a name.
    const gif = new TextEncoder().encode(`GIF89a${randomBytes(64).toString("hex")}`);
    const jpeg = new Uint8Array(await sharp(await png(320, 200)).jpeg().toBuffer());
    const html = new TextEncoder().encode(`<!doctype html><html><body><script>alert(${randomInt(1, 1e6)})</script></body></html>`);
    for (const [name, body] of [
      ["a GIF sent as PNG", gif],
      ["a JPEG sent as PNG (the browser converts a JPEG before it uploads)", jpeg],
      ["a page sent as PNG", html],
      ["random bytes", new Uint8Array(randomBytes(512))],
    ] as const) {
      expect(await put({ body }), name).toMatchObject({ status: 415, body: { success: false, error: ie.unsupported_type } });
    }
    expect(await put({ body: jpeg, headers: { "content-type": "image/webp" } })).toMatchObject({ status: 415, body: { success: false, error: ie.unsupported_type } });

    // Too large: declared past the purpose's 4 MB, a body past what it declared, and more pixels than the box.
    await freshUploads();
    const small = await png(320, 200);
    expect(await put({ body: small, headers: { "content-length": String(4_194_305) } })).toMatchObject({ status: 413, body: { success: false, error: TOO_LARGE } });
    expect(await put({ body: small, headers: { "content-length": String(small.byteLength - randomInt(1, 32)) } })).toMatchObject({
      status: 413,
      body: { success: false, error: TOO_LARGE },
    });
    expect(await put({ body: await png(3841, 2160) })).toMatchObject({ status: 422, body: { success: false, error: TOO_MANY_PIXELS } });
    expect(await put({ body: await png(3840, 2161) })).toMatchObject({ status: 422, body: { success: false, error: TOO_MANY_PIXELS } });

    const svg = (inner: string, attrs = "") =>
      new TextEncoder().encode(`<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="1600" height="900" ${attrs}>${inner}</svg>`);
    const n = randomInt(1, 1e6);
    await freshUploads();
    for (const [name, body] of [
      ["a script", svg(`<script>fetch("/api/${n}")</script><rect width="10" height="10"/>`)],
      ["an event handler", svg(`<rect width="10" height="10"/>`, `onload="alert(${n})"`)],
      ["a foreign object", svg(`<foreignObject width="10" height="10"><body xmlns="http://www.w3.org/1999/xhtml">x${n}</body></foreignObject>`)],
      ["an image from another site", svg(`<image href="https://evil.example/${n}.png" width="10" height="10"/>`)],
      ["a file of the server", svg(`<image xlink:href="file:///etc/passwd" width="10" height="${n}"/>`)],
      ["a javascript link", svg(`<a xlink:href="javascript:alert(${n})"><rect width="10" height="10"/></a>`)],
    ] as const) {
      expect(await put({ body, headers: { "content-type": "image/svg+xml" } }), name).toMatchObject({ status: 422, body: { success: false, error: ie.unsafe_svg } });
    }
    // A document type (where an entity that reads a file of the server would be declared) is not taken as an SVG at all.
    const entity = new TextEncoder().encode(
      `<!DOCTYPE svg [<!ENTITY x SYSTEM "file:///etc/passwd">]><svg xmlns="http://www.w3.org/2000/svg" width="10" height="${n}"><text>&x;</text></svg>`,
    );
    expect(await put({ body: entity, headers: { "content-type": "image/svg+xml" } })).toMatchObject({ status: 415, body: { success: false, error: ie.unsupported_type } });
    expect(await snapshot(a.id)).toEqual(before);

    // A plain drawing does go through, drawn to a PNG: nothing of the SVG's text is kept. It fills half of the canvas,
    // since one flat color over all of it is an empty picture (PR 7g-2).
    await freshUploads();
    const safe = await put({ body: svg(`<rect width="800" height="900" fill="#${randomBytes(3).toString("hex")}"/>`), headers: { "content-type": "image/svg+xml" } });
    expect(safe.status).toBe(200);
    const drawn = (safe.body.data as Uploaded).image;
    expect((await files(a.id)).find((f) => f.id === drawn.fileId)).toMatchObject({ purpose: "glass_background", content_type: "image/png" });
  });

  it("«Quitar» takes the image off the draft: its file is soft-deleted when no other version names it, and kept when the published one does", async () => {
    signIn(a, editorA);
    const first = (await put({ body: await png() })).body.data as Uploaded;
    const removed = await actions.removeThemeImageAction({ draft: refOf(first.draft), space: SPACE });
    expect(removed).toMatchObject({ success: true, data: { image: null } });
    expect((removed as { data: { message: string } }).data.message).toBe(`Quitamos el fondo de Glass del borrador ${first.draft.version}.`);
    expect((await draftOf(a.id))!.glass_background_file_id).toBeNull();
    expect((await files(a.id)).find((f) => f.id === first.image.fileId)!.deleted_at).not.toBeNull();
    expect((await audits(a.id)).at(-1)!.diff).toMatchObject({
      glass_background: [first.image.fileId, null],
      image: { space: "glass_background", before: { id: first.image.fileId, sha256: first.image.sha256 }, after: null, before_deleted: true },
    });

    // Published with an image: «Quitar» without a draft starts one from it, without the image; the published file stays.
    const emptied = (await draftOf(a.id))!;
    const kept = (await put({ query: refQuery({ id: emptied.id, updatedAt: emptied.updated_at }), body: await png() })).body.data as Uploaded;
    const published = await publishDraft();
    expect(published.glass_background_file_id).toBe(kept.image.fileId);
    const again = await actions.removeThemeImageAction({ draft: null, space: SPACE });
    expect(again).toMatchObject({ success: true, data: { image: null } });
    expect(await draftOf(a.id)).toMatchObject({ glass_background_file_id: null, preset_id: published.preset_id });
    expect((await publishedOf(a.id))!.glass_background_file_id).toBe(kept.image.fileId);
    expect((await files(a.id)).find((f) => f.id === kept.image.fileId)!.deleted_at).toBeNull();
    expect((await audits(a.id)).at(-1)!.diff).toMatchObject({ image: { space: "glass_background", before_deleted: false } });
  });
});

describe("Glass's background in the versions (D18, PR 7f-2)", () => {
  it("takes only the tenant's live file of the purpose glass_background, and gives that purpose to no other space", async () => {
    signIn(a, editorA);
    const scope = { userId: editorA.authId, tenantId: a.id, aal: "aal2" as const };
    /** Uploads into a's draft as it is now, and gives the file's id. */
    const upload = async (space: string, body: Uint8Array) => {
      const current = await draftOf(a.id);
      const res = await put({ space, query: current ? refQuery({ id: current.id, updatedAt: current.updated_at }) : "", body });
      expect(res.status, space).toBe(200);
      return (res.body.data as Uploaded).image.fileId;
    };
    const glassFile = await upload(SPACE, await png());
    const loginFile = await upload("login_background", await png());
    const logoFile = await upload("logo_dark", await png(200, 60));
    signIn(b, editorB);
    const foreign = ((await put({ body: await png() })).body.data as Uploaded).image.fileId;
    signIn(a, editorA);
    const draft = (await draftOf(a.id))!;
    const before = await snapshot(a.id);

    const set = (column: "glass_background_file_id" | "login_background_file_id" | "logo_dark_file_id" | "favicon_file_id", fileId: string) => {
      const target =
        column === "glass_background_file_id"
          ? asSession(scope, (tx) => tx.$executeRaw`UPDATE public.theme_versions SET glass_background_file_id = ${fileId}::uuid WHERE id = ${draft.id}::uuid`)
          : column === "login_background_file_id"
            ? asSession(scope, (tx) => tx.$executeRaw`UPDATE public.theme_versions SET login_background_file_id = ${fileId}::uuid WHERE id = ${draft.id}::uuid`)
            : column === "logo_dark_file_id"
              ? asSession(scope, (tx) => tx.$executeRaw`UPDATE public.theme_versions SET logo_dark_file_id = ${fileId}::uuid WHERE id = ${draft.id}::uuid`)
              : asSession(scope, (tx) => tx.$executeRaw`UPDATE public.theme_versions SET favicon_file_id = ${fileId}::uuid WHERE id = ${draft.id}::uuid`);
      return target.then(
        (count) => `changed ${count}`,
        (error: unknown) => (error instanceof Error && error.message.includes("theme.file_not_valid") ? "theme.file_not_valid" : `other: ${String(error)}`),
      );
    };
    for (const [name, column, fileId] of [
      ["the login's background as Glass's", "glass_background_file_id", loginFile],
      ["a logo as Glass's background", "glass_background_file_id", logoFile],
      ["another tenant's Glass background", "glass_background_file_id", foreign],
      ["a file that does not exist", "glass_background_file_id", randomUUID()],
      ["Glass's background as the login's", "login_background_file_id", glassFile],
      ["Glass's background as a logo", "logo_dark_file_id", glassFile],
      ["Glass's background as the favicon", "favicon_file_id", glassFile],
    ] as const) {
      expect(await set(column, fileId), name).toBe("theme.file_not_valid");
    }
    expect(await snapshot(a.id)).toEqual(before);
  });

  it("a published version never changes, its image included, and a file a version names is never deleted", async () => {
    signIn(a, editorA);
    const uploaded = (await put({ body: await png() })).body.data as Uploaded;
    const image = uploaded.image;
    await save("glass", refOf(uploaded.draft));
    const published = await publishDraft();
    expect(published).toMatchObject({ preset_id: "glass", glass_background_file_id: image.fileId });
    const scope = { userId: editorA.authId, tenantId: a.id, aal: "aal2" as const };

    // The editor, at AAL2 with the key: the policy lets a draft be changed, never a published version.
    expect(await asSession(scope, (tx) => tx.$executeRaw`UPDATE public.theme_versions SET glass_background_file_id = NULL WHERE id = ${published.id}::uuid`)).toBe(0);
    expect(await asSession(scope, (tx) => tx.$executeRaw`UPDATE public.theme_versions SET preset_id = 'clean' WHERE id = ${published.id}::uuid`)).toBe(0);
    // No DELETE for the app's role, on the versions or on the files (soft delete only).
    for (const table of ["theme_versions", "stored_files"] as const) {
      const refused = await asSession(scope, (tx) => tx.$executeRawUnsafe(`DELETE FROM public.${table} WHERE tenant_id = $1::uuid`, a.id)).then(
        () => "deleted",
        (error: unknown) => (error instanceof Error && /permission denied/.test(error.message) ? "permission denied" : `other: ${String(error)}`),
      );
      expect(refused, table).toBe("permission denied");
    }
    // The file the published version names cannot be soft-deleted.
    const softDelete = await asSession(scope, (tx) => tx.$executeRaw`UPDATE public.stored_files SET deleted_at = now() WHERE id = ${image.fileId}::uuid`).then(
      (count) => `changed ${count}`,
      (error: unknown) => (error instanceof Error && error.message.includes("storage.file_in_use") ? "storage.file_in_use" : `other: ${String(error)}`),
    );
    expect(softDelete).toBe("storage.file_in_use");

    // The platform's own role is refused by the table's guard: the image of a published version, and of one it retires.
    const failure = async (sql: string, params: unknown[]) => {
      await db.query("BEGIN");
      try {
        await db.query(sql, params);
        return null;
      } catch (error) {
        return (error as { message: string }).message;
      } finally {
        await db.query("ROLLBACK");
      }
    };
    expect(await failure("UPDATE public.theme_versions SET glass_background_file_id = NULL WHERE id = $1", [published.id])).toBe("theme.not_draft");
    expect(await failure("UPDATE public.theme_versions SET status = 'retired', glass_background_file_id = NULL WHERE id = $1", [published.id])).toBe("theme.not_draft");
    expect(await publishedOf(a.id)).toEqual(published);
    expect((await files(a.id)).find((f) => f.id === image.fileId)!.deleted_at).toBeNull();

    // A draft is discarded as it is: discarding while changing its image is refused too.
    const draft = await save("glass", null);
    expect(draft.glass_background_file_id).toBe(image.fileId);
    expect(await failure("UPDATE public.theme_versions SET status = 'discarded', glass_background_file_id = NULL WHERE id = $1", [draft.id])).toBe("theme.not_draft");
  });

  it("travels with the draft and the versions whatever their preset, and is served only while the published preset is Glass", async () => {
    signIn(a, editorA);
    // A draft of Soft with the image, published: the version names it, and no page learns of it.
    const soft = await save("soft", null);
    const image = ((await put({ query: refQuery(refOf({ id: soft.id, updatedAt: soft.updated_at })), body: await png(1280, 720) })).body.data as Uploaded).image;
    const v1 = await publishDraft();
    expect(v1).toMatchObject({ preset_id: "soft", glass_background_file_id: image.fileId });
    expect(await readTenantTheme(a.id)).toMatchObject({ presetId: "soft", glassBackground: null });
    expect(await getGlassBackground(a.id)).toBeNull();
    await expectRefused(image, "published with Soft: the editor at AAL2");
    signIn(a, a.employee, "aal1");
    await expectRefused(image, "published with Soft: an employee at AAL1");

    // A new draft takes the published image with it; choosing Glass in the draft shows nothing yet.
    signIn(a, editorA);
    const glassDraft = await save("glass", null);
    expect(glassDraft).toMatchObject({ preset_id: "glass", glass_background_file_id: image.fileId });
    expect(await getGlassBackground(a.id)).toBeNull();
    await expectRefused(image, "Glass only in the draft");

    // Published with Glass: every session of the tenant reads it, at AAL1 or AAL2, cached for good by its hash.
    const v2 = await publishDraft();
    expect(v2).toMatchObject({ preset_id: "glass", glass_background_file_id: image.fileId });
    expect(await readTenantTheme(a.id)).toMatchObject({ presetId: "glass", glassBackground: { fileId: image.fileId, sha256: image.sha256 } });
    expect(await getGlassBackground(a.id)).toBe(`/api/brand/${image.fileId}/${image.sha256}`);
    for (const [user, aal] of [
      [a.employee, "aal1"],
      [a.employee, "aal2"],
      [editorA, "aal2"],
      [noKey, "aal1"],
    ] as const) {
      signIn(a, user, aal);
      await expectServed(image, `published with Glass: ${aal}`);
    }
    // Another tenant's session, and no session: the 404 of a file that does not exist.
    signIn(b, b.employee, "aal1");
    await expectRefused(image, "another tenant's employee");
    signIn(b, editorB, "aal2");
    await expectRefused(image, "another tenant's editor at AAL2");
    expect(await getGlassBackground(b.id)).toBeNull();
    mockGetClaims.mockResolvedValue(null);
    await expectRefused(image, "no session");
    signIn(a, a.employee, "aal1");
    await expectRefused({ fileId: image.fileId, sha256: randomBytes(32).toString("hex") }, "another hash");

    // Glass published with one image and another in the draft: the draft's is not served, to the editor either.
    signIn(a, editorA);
    const next = ((await put({ body: await png(1024, 640) })).body.data as Uploaded).image;
    expect(next.fileId).not.toBe(image.fileId);
    expect(await draftOf(a.id)).toMatchObject({ preset_id: "glass", glass_background_file_id: next.fileId });
    await expectRefused(next, "Glass published with another image: the draft's");
    await expectServed(image, "Glass published: its own image, with another in the draft");
    // Published: the new image is served, and the one that only retired versions name is not (v2 is a Glass too).
    const v3 = await publishDraft();
    expect(v3).toMatchObject({ preset_id: "glass", glass_background_file_id: next.fileId });
    expect(await getGlassBackground(a.id)).toBe(`/api/brand/${next.fileId}/${next.sha256}`);
    signIn(a, a.employee, "aal1");
    await expectServed(next, "Glass published with the new image");
    await expectRefused(image, "the image of a retired Glass version");

    // Another preset published: the version still names its image, and it is no longer served.
    signIn(a, editorA);
    await save("clean", null);
    const v4 = await publishDraft();
    expect(v4).toMatchObject({ preset_id: "clean", glass_background_file_id: next.fileId });
    expect(await readTenantTheme(a.id)).toMatchObject({ presetId: "clean", glassBackground: null });
    expect(await getGlassBackground(a.id)).toBeNull();
    await expectRefused(next, "published with Clean again");
    await expectRefused(image, "published with Clean again: the older image");
    signIn(a, a.employee, "aal1");
    await expectRefused(next, "published with Clean again: an employee");

    // Restoring the first Glass version publishes a copy of it with ITS image, not the one published now: that one
    // is served again, and the newer one is not.
    signIn(a, editorA);
    expect(await actions.restoreThemeVersionAction({ versionId: v2.id, publishedId: v4.id })).toMatchObject({ success: true });
    const v5 = (await publishedOf(a.id))!;
    expect(v5).toMatchObject({ preset_id: "glass", glass_background_file_id: image.fileId });
    expect(v5.id).not.toBe(v2.id);
    expect((await audits(a.id)).at(-1)!.diff).toMatchObject({ action: "restore", preset: ["clean", "glass"], glass_background: [next.fileId, image.fileId] });
    signIn(a, a.employee, "aal1");
    await expectServed(image, "restored with Glass");
    await expectRefused(next, "restored with Glass: the image of the versions it replaced");

    // A suspended tenant reads nothing, and back to Clean (nothing published) neither.
    await db.query("UPDATE public.tenants SET suspended_at = now() WHERE id = $1", [a.id]);
    try {
      await expectRefused(image, "a suspended tenant");
    } finally {
      await db.query("UPDATE public.tenants SET suspended_at = NULL WHERE id = $1", [a.id]);
    }
    signIn(a, editorA);
    expect(await actions.resetThemeAction({ publishedId: v5.id })).toMatchObject({ success: true });
    expect(await readTenantTheme(a.id)).toBeNull();
    expect(await getGlassBackground(a.id)).toBeNull();
    await expectRefused(image, "back to Clean");
    await expectRefused(next, "back to Clean: the newer image");
    // Neither image was ever erased: the retired versions still name them.
    for (const kept of [image, next]) expect((await files(a.id)).find((f) => f.id === kept.fileId)!.deleted_at).toBeNull();
  });

  it("two companies with Glass published, each with its image: each reads its own and gets the other's as a file that does not exist", async () => {
    const publishGlass = async (tenant: TestTenant, editor: TestUser) => {
      signIn(tenant, editor);
      const uploaded = (await put({ body: await png() })).body.data as Uploaded;
      expect(await actions.saveThemeDraftAction({ draft: refOf(uploaded.draft), presetId: "glass", loginBrand: false, glassVariant: "panel", ...NO_BRAND })).toMatchObject({ success: true });
      const draft = (await draftOf(tenant.id))!;
      expect(await actions.publishThemeAction({ id: draft.id, updatedAt: draft.updated_at })).toMatchObject({ success: true });
      expect(await publishedOf(tenant.id)).toMatchObject({ preset_id: "glass", glass_background_file_id: uploaded.image.fileId });
      return uploaded.image;
    };
    const ofA = await publishGlass(a, editorA);
    const ofB = await publishGlass(b, editorB);
    expect(await getGlassBackground(a.id)).toBe(`/api/brand/${ofA.fileId}/${ofA.sha256}`);
    expect(await getGlassBackground(b.id)).toBe(`/api/brand/${ofB.fileId}/${ofB.sha256}`);
    for (const [user, aal] of [
      [b.employee, "aal1"],
      [editorB, "aal2"],
    ] as const) {
      signIn(b, user, aal);
      await expectServed(ofB, `the other company's own image: ${aal}`, b);
      await expectRefused(ofA, `this company's image asked by the other company: ${aal}`);
      // Its own file's id with the other image's hash, and the other way round, name no file either.
      await expectRefused({ fileId: ofB.fileId, sha256: ofA.sha256 }, "its own file with the other's hash");
      await expectRefused({ fileId: ofA.fileId, sha256: ofB.sha256 }, "the other's file with its own hash");
    }
    signIn(a, a.employee, "aal1");
    await expectServed(ofA, "this company's own image");
    await expectRefused(ofB, "the other company's image asked by this company");
  });

  it("a draft that an image of another space starts takes the published Glass background with it", async () => {
    signIn(a, editorA);
    const uploaded = (await put({ body: await png() })).body.data as Uploaded;
    const image = uploaded.image;
    // PR 7f-3: with a variant of its own, which the new draft takes too.
    expect(await actions.saveThemeDraftAction({ draft: refOf(uploaded.draft), presetId: "glass", loginBrand: false, glassVariant: "intense", ...NO_BRAND })).toMatchObject({ success: true });
    const published = await publishDraft();
    expect(published).toMatchObject({ glass_background_file_id: image.fileId, glass_variant: "intense" });
    expect(await draftOf(a.id)).toBeNull();
    // A logo uploaded with no draft: the draft starts as a copy of the published version, Glass's image included.
    const logo = await put({ space: "logo_light", body: await png(320, 96) });
    expect(logo.status).toBe(200);
    const started = (await draftOf(a.id))!;
    expect(started).toMatchObject({ preset_id: "glass", glass_variant: "intense", glass_background_file_id: image.fileId, logo_light_file_id: (logo.body.data as Uploaded).image.fileId });
    // Published, the image is still the version's: nothing dropped it on the way.
    expect(await publishDraft()).toMatchObject({ glass_background_file_id: image.fileId });
    expect((await files(a.id)).find((f) => f.id === image.fileId)!.deleted_at).toBeNull();
  });

  it("is never the login's: login_brand and login_brand_file give nothing of it, with the opt-in and Glass published", async () => {
    signIn(a, editorA);
    const first = (await put({ body: await png() })).body.data as Uploaded;
    const image = first.image;
    // With the logo for light backgrounds too, so that the login and the emails do have a brand to give.
    const logo = ((await put({ space: "logo_light", query: refQuery(first.draft), body: await png(320, 96) })).body.data as Uploaded).image;
    const draft = (await draftOf(a.id))!;
    expect(await actions.saveThemeDraftAction({ draft: refOf({ id: draft.id, updatedAt: draft.updated_at }), presetId: "glass", loginBrand: true, glassVariant: "panel", ...NO_BRAND })).toMatchObject({
      success: true,
    });
    await publishDraft();
    const slug = (await db.query<{ slug: string }>("SELECT slug FROM public.tenants WHERE id = $1", [a.id])).rows[0]!.slug;
    const login = await asSession({ userId: editorA.authId, tenantId: a.id, aal: "aal2" }, (tx) => tx.$queryRaw<Record<string, unknown>[]>`SELECT * FROM public.login_brand(${slug})`);
    expect(login).toHaveLength(1);
    expect(Object.keys(login[0]!).filter((key) => key.includes("glass"))).toEqual([]);
    expect(JSON.stringify(login[0])).not.toContain(image.fileId);
    // The login does give the logo: the answer is not an empty one that names nothing.
    expect(JSON.stringify(login[0])).toContain(logo.fileId);
    const file = await asSession({ userId: editorA.authId, tenantId: a.id, aal: "aal2" }, (tx) =>
      tx.$queryRaw<unknown[]>`SELECT * FROM public.login_brand_file(${slug}, ${image.fileId}::uuid, ${image.sha256})`,
    );
    expect(file).toEqual([]);
    // The emails' brand names nothing of it either (the worker's functions, read here by the platform's role).
    const branding = await db.query("SELECT * FROM public.email_branding($1)", [a.id]);
    expect(branding.rowCount).toBe(1);
    const emailLogo = await db.query("SELECT * FROM public.email_logo($1)", [a.id]);
    // The emails' logo is there (the copy of the light logo), so the two checks below read a real answer.
    expect(emailLogo.rowCount).toBe(1);
    for (const text of [JSON.stringify(branding.rows), JSON.stringify(emailLogo.rows)]) {
      expect(text).not.toContain(image.fileId);
      expect(text).not.toContain(image.sha256);
    }
  });
});
