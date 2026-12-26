import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createHash, randomBytes, randomInt } from "node:crypto";
import pg from "pg";
import sharp from "sharp";
import type { SupabaseClient } from "@supabase/supabase-js";
import { createObjectStore, storageConfigFromEnv } from "@scaliahr/storage";
import { ANIMATED_SVGS, EMPTY_SVGS, STILL_SVGS, acTL, animatedPng, pngChunk, pngText, pngWith, u32 } from "../storage/image-fixtures";
import { integrationEnv } from "./helpers/env";
import { TestWorld, type TestTenant, type TestUser } from "./helpers/world";

/**
 * D18 (Phase 11, PR 7e-1): the image upload route, PUT /api/theme/images/<space>,
 * and «Quitar», against the local database and Storage (the user's answers 2,
 * 4, 5 and 9). The first route that writes: its checks run in order, and a
 * refused request leaves no row, no draft change and no audit entry:
 * - another tenant's draft, a session without AAL2, without the key or with
 *   view only;
 * - another Origin, or Sec-Fetch-Site other than same-origin (or none);
 * - Content-Length missing, past the purpose's limit, or smaller than the body
 *   (the body is cut at what was declared);
 * - a file whose bytes are not the type it claims, an SVG past the limits;
 * - a full queue of image slots: 503 with Retry-After, then the upload goes;
 * - the 11th upload in 5 minutes (theme_upload, 429), and zod (a space this PR
 *   does not take, an unknown key, a draft without its updated_at).
 * The draft as reviewed is locked (a stale updated_at is the 7d conflict, and
 * another person's draft is never overwritten); the replaced or removed file
 * is soft-deleted only when no other version names it; THEME_UPDATED carries
 * both files' ids and SHA-256. A draft started while a restore is still open
 * waits for the tenant's version lock and copies what the restore publishes.
 * The images are generated with random colors and sizes on each run.
 */

const env = integrationEnv();
process.env.DATABASE_URL = env.prismaAppDbUrl;
process.env.STORAGE_LINK_SECRET = randomBytes(32).toString("base64url");

// PR 7e-2b: what makes the email copy fail, per case. Its write fails at Storage, or the image is too complex for it.
const copyFault = vi.hoisted(() => ({ put: false, tooComplex: false, sharp: false }));
vi.mock("@scaliahr/storage", async () => {
  const actual = await vi.importActual<typeof import("@scaliahr/storage")>("@scaliahr/storage");
  return {
    ...actual,
    createObjectStore: (...args: Parameters<typeof actual.createObjectStore>) => {
      const real = actual.createObjectStore(...args);
      return {
        ...real,
        put: async (...put: Parameters<typeof real.put>) => {
          if (copyFault.put && put[0].includes("/email_logo/")) throw new actual.StorageError("request_failed", 503);
          return real.put(...put);
        },
      };
    },
  };
});
vi.mock("@/lib/storage/image", async () => {
  const actual = await vi.importActual<typeof import("@/lib/storage/image")>("@/lib/storage/image");
  return {
    ...actual,
    processImage: async (...args: Parameters<typeof actual.processImage>) => {
      if (copyFault.tooComplex && args[2]?.emailCopy) throw new actual.EmailLogoTooComplex();
      if (copyFault.sharp && args[2]?.emailCopy) throw new Error("vips: the copy could not be drawn");
      return actual.processImage(...args);
    },
  };
});
const mockGetClaims = vi.fn();
const session: { client: SupabaseClient | null } = { client: null };
vi.mock("server-only", () => ({}));
vi.mock("@/lib/supabase/claims", () => ({ getClaims: (...args: unknown[]) => mockGetClaims(...args) }));
vi.mock("@/lib/supabase/server", () => ({ createClient: async () => session.client }));
vi.mock("@/lib/log/request-context", () => ({ requestContext: async () => ({ requestId: "req-theme-images" }) }));
vi.mock("next/headers", () => ({ headers: async () => new Headers({ "user-agent": "vitest-theme-images", "x-forwarded-for": "203.0.113.82" }) }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn(), revalidateTag: vi.fn(), unstable_cache: (fn: (...a: unknown[]) => unknown) => fn }));
vi.mock("react", async () => {
  const actual = await vi.importActual<typeof import("react")>("react");
  return { ...actual, cache: (fn: (...a: unknown[]) => unknown) => fn };
});

const { PUT } = await import("@/app/api/theme/images/[space]/route");
const actions = await import("@/app/(protected)/admin-center/theme/actions");
const { withImageSlot, imageGateState, IMAGE_SLOTS, IMAGE_QUEUE, IMAGE_RETRY_AFTER_SECONDS } = await import("@/lib/storage/image-gate");
const { RATE_LIMITS } = await import("@/lib/rate-limit");
const { messages } = await import("@/lib/i18n/es-MX");
const { prisma } = await import("@/lib/db/tenant-client");

const t = messages.themeManager;
const ie = t.imageErrors;

// PR 7g-1: the refusals say the space's own limit, written out here as the person reads them.
const tooLarge = (most: string) => `La imagen pesa más de ${most}, lo máximo en este espacio. Sube una más pequeña o con menos detalle.`;
const TOO_LARGE = {
  logo_light: tooLarge("1 MB"),
  logo_dark: tooLarge("1 MB"),
  favicon: tooLarge("256 KB"),
  login_background: tooLarge("4 MB"),
  glass_background: tooLarge("4 MB"),
} as const;
const tooManyPixels = (box: string) => `La imagen mide más de ${box}, lo máximo en este espacio. Achícala y vuelve a subirla.`;
const withId = (text: string) => `${text} Código: req-theme-images`;
const HOST = "acme.scalia.test";

const db = new pg.Client({ connectionString: env.dbUrl });
await db.connect();
const world = new TestWorld(env, db);
const store = createObjectStore(storageConfigFromEnv(process.env));

let a: TestTenant;
let b: TestTenant;
let editorA: TestUser;
let otherEditorA: TestUser;
let editorB: TestUser;
let viewer: TestUser;
let noKey: TestUser;

function signIn(tenant: TestTenant, user: TestUser, aal: "aal1" | "aal2" = "aal2") {
  session.client = user.client;
  mockGetClaims.mockResolvedValue({ userId: user.authId, email: user.email, tenantId: tenant.id, appRole: null, aal });
}

/** A PNG of a random color and size, made on this run. */
async function png(width = randomInt(40, 400), height = randomInt(40, 400)): Promise<Uint8Array> {
  const background = { r: randomInt(0, 256), g: randomInt(0, 256), b: randomInt(0, 256), alpha: 1 };
  return new Uint8Array(await sharp({ create: { width, height, channels: 4, background } }).png().toBuffer());
}

interface Put {
  space?: string;
  query?: string;
  body: Uint8Array;
  headers?: Record<string, string | null>;
}

/** The request as the browser sends it from the editor, with each header replaceable (null leaves it out). */
function request({ space = "logo_light", query = "", body, headers = {} }: Put): [Request, { params: Promise<{ space: string }> }] {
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
  const req = new Request(`https://${HOST}/api/theme/images/${space}${query}`, { method: "PUT", headers: sent, body: stream, duplex: "half" } as RequestInit);
  return [req, { params: Promise.resolve({ space }) }];
}

async function put(input: Put): Promise<{ status: number; body: Record<string, unknown>; headers: Headers }> {
  const response = await PUT(...request(input));
  return { status: response.status, body: (await response.json()) as Record<string, unknown>, headers: response.headers };
}

const refQuery = (draft: { id: string; updatedAt: string }) => `?${new URLSearchParams({ draft: draft.id, updatedAt: draft.updatedAt }).toString()}`;

interface DraftRow {
  id: string;
  version: number;
  status: string;
  updated_at: string;
  logo_light_file_id: string | null;
  logo_dark_file_id: string | null;
  login_background_file_id: string | null;
  favicon_file_id: string | null;
}

async function versions(tenantId: string): Promise<DraftRow[]> {
  return (
    await db.query<DraftRow>(
      `SELECT id::text, version, status, updated_at::text, logo_light_file_id::text, logo_dark_file_id::text,
              login_background_file_id::text, favicon_file_id::text
         FROM public.theme_versions WHERE tenant_id = $1 ORDER BY version`,
      [tenantId],
    )
  ).rows;
}

const draftOf = async (tenantId: string) => (await versions(tenantId)).find((v) => v.status === "draft") ?? null;

async function files(tenantId: string): Promise<{ id: string; sha256: string; deleted_at: string | null; purpose: string }[]> {
  return (await db.query("SELECT id::text, sha256, deleted_at::text, purpose FROM public.stored_files WHERE tenant_id = $1 ORDER BY created_at, id", [tenantId])).rows;
}

interface CopyRow {
  id: string;
  key: string;
  content_type: string;
  byte_size: number;
  width: number;
  height: number;
  sha256: string;
  deleted_at: string | null;
  deleted_by: string | null;
}

/** PR 7e-2b: the email copies of a logo (one at most, stored_files_source_key). */
async function copiesOf(sourceId: string): Promise<CopyRow[]> {
  return (
    await db.query<CopyRow>(
      `SELECT id::text, key, content_type, byte_size, width, height, sha256, deleted_at::text, deleted_by::text
         FROM public.stored_files WHERE source_file_id = $1 AND purpose = 'email_logo'`,
      [sourceId],
    )
  ).rows;
}

/** The copy of an uploaded logo of `width` × `height`: inside 480 × 80, never enlarged, its bytes stored as recorded. */
async function expectCopy(copy: CopyRow, width: number, height: number) {
  const scale = Math.min(1, 480 / width, 80 / height);
  expect(copy).toMatchObject({ content_type: "image/png", deleted_at: null });
  expect(Math.abs(copy.width - width * scale)).toBeLessThanOrEqual(1);
  expect(Math.abs(copy.height - height * scale)).toBeLessThanOrEqual(1);
  expect(copy.byte_size).toBeLessThanOrEqual(102_400);
  const bytes = await store.getBytes(copy.key);
  expect(bytes).not.toBeNull();
  expect(bytes!.byteLength).toBe(copy.byte_size);
  expect(createHash("sha256").update(bytes!).digest("hex")).toBe(copy.sha256);
  expect(await sharp(bytes!).metadata()).toMatchObject({ format: "png", width: copy.width, height: copy.height, hasAlpha: true });
}

async function audits(tenantId: string): Promise<{ entity_id: string; diff: Record<string, unknown> }[]> {
  return (
    await db.query(
      `SELECT entity_id, diff FROM public.audit_logs WHERE tenant_id = $1 AND action = 'THEME_UPDATED' ORDER BY created_at, id`,
      [tenantId],
    )
  ).rows;
}

/** What a refused request must leave as it was. */
async function snapshot(tenantId: string) {
  return { versions: await versions(tenantId), files: await files(tenantId), audits: (await audits(tenantId)).length };
}

async function resetTheme(tenantId: string) {
  // The superuser's cleanup between cases: the app never deletes a version or a file (soft delete only).
  await db.query("DELETE FROM public.audit_logs WHERE tenant_id = $1 AND action = 'THEME_UPDATED'", [tenantId]);
  await db.query("DELETE FROM public.theme_versions WHERE tenant_id = $1", [tenantId]);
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
  const editRoleA = await role(a, [["admin.manage_theme", "edit"]]);
  editorA = await world.addMember(a.id, "employee");
  await world.grantRoleTo(a.id, editRoleA, editorA.userId);
  otherEditorA = await world.addMember(a.id, "employee");
  await world.grantRoleTo(a.id, editRoleA, otherEditorA.userId);
  editorB = await world.addMember(b.id, "employee");
  await world.grantRoleTo(b.id, await role(b, [["admin.manage_theme", "edit"]]), editorB.userId);
  viewer = await world.addMember(a.id, "employee");
  await world.grantRoleTo(a.id, await role(a, [["admin.manage_theme", "view"]]), viewer.userId);
  noKey = await world.addMember(a.id, "employee");
  await world.grantRoleTo(a.id, await role(a, [["admin_center.access", "view"], ["admin.manage_notifications", "edit"]]), noKey.userId);
}, 180_000);

beforeEach(async () => {
  copyFault.put = false;
  copyFault.tooComplex = false;
  copyFault.sharp = false;
  // Each case starts with a fresh theme_upload bucket; the limiter's own case spends it.
  await db.query("DELETE FROM public.rate_limits WHERE action = 'theme_upload'");
  await resetTheme(a.id);
  await resetTheme(b.id);
});

afterAll(async () => {
  try {
    await world.cleanup();
  } finally {
    await Promise.all([db.end(), prisma.$disconnect()]);
  }
});

describe("uploading an image into the draft (D18, PR 7e-1)", () => {
  it("starts the draft when there is none, records the file and writes one THEME_UPDATED with its SHA-256", async () => {
    signIn(a, editorA);
    const before = new Set((await files(a.id)).map((f) => f.id));
    const body = await png();
    const res = await put({ body });
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const data = res.body.data as { draft: { id: string; updatedAt: string; version: number }; image: { fileId: string; sha256: string; url: string } };
    const draft = await draftOf(a.id);
    expect(draft).toMatchObject({ id: data.draft.id, updated_at: data.draft.updatedAt, logo_light_file_id: data.image.fileId });
    expect(data.image.url).toMatch(new RegExp(`^/api/files/${data.image.fileId}\\?e=\\d+&s=`));
    expect(res.body.success).toBe(true);
    expect(res.body.message).toBeUndefined();
    expect((res.body.data as { message: string }).message).toBe(t.images.uploaded(t.images.spaces.logo_light.label, draft!.version));
    // PR 7e-2b: the logo for light backgrounds is recorded with its email copy, linked to it by source_file_id.
    const stored = (await files(a.id)).filter((f) => !before.has(f.id));
    expect(stored.map((f) => f.purpose).sort()).toEqual(["email_logo", "logo"]);
    expect(stored.find((f) => f.purpose === "logo")).toMatchObject({ id: data.image.fileId, sha256: data.image.sha256, deleted_at: null });
    const copies = await copiesOf(data.image.fileId);
    expect(copies).toHaveLength(1);
    const { width, height } = await sharp(body).metadata();
    await expectCopy(copies[0]!, width!, height!);
    const entries = await audits(a.id);
    expect(entries).toHaveLength(1);
    expect(entries[0]!.entity_id).toBe(draft!.id);
    expect(entries[0]!.diff).toMatchObject({
      action: "save_draft",
      logo_light: [null, data.image.fileId],
      image: { space: "logo_light", before: null, after: { id: data.image.fileId, sha256: data.image.sha256 }, before_deleted: false },
    });
  });

  it("replaces the image of the draft as reviewed: the old file is soft-deleted when only the draft named it", async () => {
    signIn(a, editorA);
    const first = await put({ space: "login_background", body: await png(800, 450) });
    const firstData = first.body.data as { draft: { id: string; updatedAt: string }; image: { fileId: string; sha256: string } };
    const second = await put({ space: "login_background", query: refQuery(firstData.draft), body: await png(900, 500) });
    expect(second.status).toBe(200);
    const secondData = second.body.data as { draft: { id: string; updatedAt: string }; image: { fileId: string; sha256: string } };
    expect(secondData.draft.id).toBe(firstData.draft.id);
    expect(secondData.draft.updatedAt).not.toBe(firstData.draft.updatedAt);
    expect((await draftOf(a.id))!.login_background_file_id).toBe(secondData.image.fileId);
    const stored = await files(a.id);
    expect(stored.find((f) => f.id === firstData.image.fileId)!.deleted_at).not.toBeNull();
    expect(stored.find((f) => f.id === secondData.image.fileId)!.deleted_at).toBeNull();
    expect((await audits(a.id)).at(-1)!.diff).toMatchObject({
      image: {
        space: "login_background",
        before: { id: firstData.image.fileId, sha256: firstData.image.sha256 },
        after: { id: secondData.image.fileId, sha256: secondData.image.sha256 },
        before_deleted: true,
      },
    });
  });

  it("starts a draft from the version a restore still open publishes, never from the one it retires", async () => {
    signIn(a, editorA);
    // v1 published with a light logo; v2 published without it, so v1 is retired.
    const first = (await put({ body: await png() })).body.data as { draft: { id: string; updatedAt: string }; image: { fileId: string } };
    expect((await actions.publishThemeAction({ id: first.draft.id, updatedAt: first.draft.updatedAt })).success).toBe(true);
    const removed = await actions.removeThemeImageAction({ draft: null, space: "logo_light" });
    if (!removed.success) throw new Error(removed.error);
    expect((await actions.publishThemeAction({ id: removed.data.draft.id, updatedAt: removed.data.draft.updatedAt })).success).toBe(true);
    const v2 = (await versions(a.id)).find((v) => v.status === "published")!;

    // Another administrator restores v1 and has not committed yet.
    const restorer = new pg.Client({ connectionString: env.prismaAppDbUrl });
    await restorer.connect();
    try {
      await restorer.query("BEGIN");
      const claims = JSON.parse(Buffer.from(otherEditorA.token.split(".")[1]!, "base64url").toString()) as Record<string, unknown>;
      await restorer.query("SELECT set_config('request.jwt.claims', $1, true)", [JSON.stringify({ ...claims, aal: "aal2" })]);
      await restorer.query("SELECT public.theme_restore($1, $2)", [first.draft.id, v2.id]);

      // An upload without a draft meanwhile waits on the tenant's version lock, then reads what the restore published.
      const uploading = put({ space: "logo_dark", body: await png() });
      await vi.waitFor(
        async () => {
          const waiting = await db.query<{ n: number }>("SELECT count(*)::int AS n FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND wait_event = 'advisory'");
          expect(waiting.rows[0]!.n).toBeGreaterThan(0);
        },
        { timeout: 15_000, interval: 50 },
      );
      await restorer.query("COMMIT");
      const res = await uploading;
      expect(res.status).toBe(200);
      const data = res.body.data as { draft: { id: string }; image: { fileId: string } };
      const rows = await versions(a.id);
      expect(rows.map((v) => [v.version, v.status])).toEqual([
        [1, "retired"],
        [2, "retired"],
        [3, "published"],
        [4, "draft"],
      ]);
      expect(rows.find((v) => v.status === "draft")).toMatchObject({
        id: data.draft.id,
        logo_light_file_id: first.image.fileId,
        logo_dark_file_id: data.image.fileId,
      });
    } finally {
      await restorer.query("ROLLBACK");
      await restorer.end();
    }
  });

  it("keeps the old file when the published version names it, and «Quitar» follows the same rule", async () => {
    signIn(a, editorA);
    const first = await put({ body: await png() });
    const firstData = first.body.data as { draft: { id: string; updatedAt: string }; image: { fileId: string } };
    expect((await actions.publishThemeAction({ id: firstData.draft.id, updatedAt: firstData.draft.updatedAt })).success).toBe(true);
    // No draft now: the upload starts one from the published version, which still names the first file.
    const second = await put({ body: await png() });
    const secondData = second.body.data as { draft: { id: string; updatedAt: string }; image: { fileId: string } };
    expect(second.status).toBe(200);
    expect(secondData.draft.id).not.toBe(firstData.draft.id);
    expect((await files(a.id)).find((f) => f.id === firstData.image.fileId)!.deleted_at).toBeNull();
    // PR 7e-2b: the published logo's copy stays with it.
    expect((await copiesOf(firstData.image.fileId)).map((c) => c.deleted_at)).toEqual([null]);

    // «Quitar» the draft's new logo: only the draft named it, so it is soft-deleted; the published one stays.
    const removed = await actions.removeThemeImageAction({ draft: { id: secondData.draft.id, updatedAt: secondData.draft.updatedAt }, space: "logo_light" });
    expect(removed.success).toBe(true);
    const stored = await files(a.id);
    expect(stored.find((f) => f.id === secondData.image.fileId)!.deleted_at).not.toBeNull();
    expect(stored.find((f) => f.id === firstData.image.fileId)!.deleted_at).toBeNull();
    // PR 7e-2b: the removed logo's copy goes with it, at the same time; the published logo's copy stays.
    const removedLogo = stored.find((f) => f.id === secondData.image.fileId)!;
    expect((await copiesOf(secondData.image.fileId)).map((c) => c.deleted_at)).toEqual([removedLogo.deleted_at]);
    expect((await copiesOf(firstData.image.fileId)).map((c) => c.deleted_at)).toEqual([null]);
    expect((await draftOf(a.id))!.logo_light_file_id).toBeNull();
    const count = (await audits(a.id)).length;

    // «Quitar» again: nothing to remove, nothing written or audited.
    if (!removed.success) throw new Error(removed.error);
    const again = await actions.removeThemeImageAction({ draft: { id: removed.data.draft.id, updatedAt: removed.data.draft.updatedAt }, space: "logo_light" });
    expect(again).toEqual({ success: true, data: { message: t.images.unchanged, draft: removed.data.draft, image: null } });
    expect(await audits(a.id)).toHaveLength(count);
  });

  it("refuses a stale updated_at with the 7d conflict and leaves the other person's draft as it is", async () => {
    signIn(a, editorA);
    const first = await put({ body: await png() });
    const stale = (first.body.data as { draft: { id: string; updatedAt: string } }).draft;
    signIn(a, otherEditorA);
    const theirs = await put({ query: refQuery(stale), body: await png() });
    expect(theirs.status).toBe(200);
    const before = await snapshot(a.id);

    signIn(a, editorA);
    const mine = await put({ query: refQuery(stale), body: await png() });
    expect(mine.status).toBe(409);
    expect(mine.body).toEqual({ success: false, error: withId(t.errors.draftChanged), stale: true });
    expect(await snapshot(a.id)).toEqual(before);

    // A draft another person started while this screen had none: 23505, also stale.
    const started = await put({ space: "logo_dark", body: await png() });
    expect(started.status).toBe(409);
    expect(started.body).toEqual({ success: false, error: withId(t.errors.draftExists), stale: true });
  });

  it("never reaches another tenant's draft", async () => {
    signIn(a, editorA);
    const draftA = (await put({ body: await png() })).body.data as { draft: { id: string; updatedAt: string } };
    const before = await snapshot(a.id);
    signIn(b, editorB);
    const res = await put({ query: refQuery(draftA.draft), body: await png() });
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ success: false, stale: true });
    expect(await snapshot(a.id)).toEqual(before);
    expect((await versions(b.id)).length).toBe(0);
    // The refused write left no row of tenant b either (its bytes are the sweep's, D75).
    expect(await files(b.id)).toEqual([]);
  });

  it("refuses a session without AAL2, with view only or without the key, before reading the body", async () => {
    const before = await snapshot(a.id);
    signIn(a, editorA, "aal1");
    expect(await put({ body: await png() })).toMatchObject({ status: 403, body: { success: false, error: t.errors.needsMfa } });
    signIn(a, viewer);
    expect(await put({ body: await png() })).toMatchObject({ status: 403, body: { success: false, error: t.errors.noPermission } });
    signIn(a, noKey);
    expect(await put({ body: await png() })).toMatchObject({ status: 403, body: { success: false, error: t.errors.noPermission } });
    mockGetClaims.mockResolvedValue(null);
    expect(await put({ body: await png() })).toMatchObject({ status: 401, body: { success: false, error: t.errors.noSession } });
    expect(await snapshot(a.id)).toEqual(before);
  });

  it("refuses a request from another Origin, or without Sec-Fetch-Site same-origin", async () => {
    signIn(a, editorA);
    const before = await snapshot(a.id);
    const cases: Record<string, string | null>[] = [
      { origin: "https://evil.example" },
      { origin: null },
      { origin: "not a url" },
      { "sec-fetch-site": "cross-site" },
      { "sec-fetch-site": "same-site" },
      { "sec-fetch-site": "none" },
      { "sec-fetch-site": null },
    ];
    for (const headers of cases) {
      expect(await put({ body: await png(), headers }), JSON.stringify(headers)).toMatchObject({ status: 403, body: { success: false, error: ie.badRequest } });
    }
    expect(await snapshot(a.id)).toEqual(before);
  });

  it("checks Content-Length: missing, past the purpose's limit, or smaller than the body", async () => {
    signIn(a, editorA);
    const before = await snapshot(a.id);
    const body = await png();
    expect((await put({ body, headers: { "content-length": null } })).status).toBe(411);
    expect((await put({ body, headers: { "content-length": "abc" } })).status).toBe(400);
    expect((await put({ body, headers: { "content-length": "0" } })).status).toBe(400);
    expect(await put({ body, headers: { "content-length": String(1_048_577) } })).toMatchObject({ status: 413, body: { success: false, error: TOO_LARGE.logo_light } });
    // The body is larger than declared: cut where the declaration ends and refused, nothing stored.
    const lie = await put({ body, headers: { "content-length": String(body.byteLength - randomInt(1, 32)) } });
    expect(lie).toMatchObject({ status: 413, body: { success: false, error: TOO_LARGE.logo_light } });
    // And smaller than declared.
    expect((await put({ body, headers: { "content-length": String(body.byteLength + 1) } })).status).toBe(400);
    expect(await snapshot(a.id)).toEqual(before);
  });

  it("refuses bytes that are not the type they claim, and an SVG past its limits with the plain message", async () => {
    signIn(a, editorA);
    const before = await snapshot(a.id);
    const disguised = new TextEncoder().encode(`GIF89a${randomBytes(64).toString("hex")}`);
    expect(await put({ body: disguised })).toMatchObject({ status: 415, body: { success: false, error: ie.unsupported_type } });
    const svg = new TextEncoder().encode(
      `<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><defs><marker id="m${randomInt(1, 1e6)}"/></defs><path d="M0 0L10 10"/></svg>`,
    );
    expect(await put({ body: svg, headers: { "content-type": "image/svg+xml" } })).toMatchObject({
      status: 422,
      body: { success: false, error: ie.unsafe_svg },
    });
    expect(ie.unsafe_svg).toBe("Exporta el SVG con el texto convertido en trazos y sin puntas de flecha, o sube un PNG.");
    expect(await snapshot(a.id)).toEqual(before);
  });

  it("answers 503 with Retry-After when the image slots and their queue are full, and uploads once they are free", async () => {
    signIn(a, editorA);
    const releases: (() => void)[] = [];
    const held: Promise<unknown>[] = [];
    for (let i = 0; i < IMAGE_SLOTS + IMAGE_QUEUE; i++) {
      held.push(withImageSlot("raster", () => new Promise<void>((resolve) => releases.push(resolve))));
    }
    // The slots are the module's for the whole file: they are freed even when an expectation fails.
    try {
      await vi.waitFor(() => expect(imageGateState()).toMatchObject({ running: IMAGE_SLOTS, waiting: IMAGE_QUEUE }));
      const before = await snapshot(a.id);
      const busy = await put({ body: await png() });
      expect(busy.status).toBe(503);
      expect(busy.headers.get("retry-after")).toBe(String(IMAGE_RETRY_AFTER_SECONDS));
      expect(busy.body).toEqual({ success: false, error: ie.busy });
      // PR 7g-2: an animated one takes no slot: it is refused before anything is decoded or drawn.
      for (const [body, type] of [[animatedPng(), "image/png"], [ANIMATED_SVGS["animate"]!, "image/svg+xml"]] as const) {
        expect(await put({ body: new Uint8Array(body), headers: { "content-type": type } })).toMatchObject({ status: 422, body: { success: false, error: ie.animated } });
      }
      expect(await snapshot(a.id)).toEqual(before);
    } finally {
      // The queued jobs take the slots as the first ones end; each one released lets the next run.
      while (releases.length > 0 || imageGateState().running > 0) {
        releases.shift()?.();
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
    }
    await Promise.all(held);
    expect((await put({ body: await png() })).status).toBe(200);
  });

  it("refuses the 11th upload in 5 minutes (theme_upload, 429) and what zod does not take", async () => {
    signIn(a, editorA);
    const body = await png();
    // A refusal after the limiter spends its token too: ten cheap ones, then the eleventh is refused first.
    for (let i = 0; i < 10; i++) expect((await put({ body, headers: { origin: "https://evil.example" } })).status).toBe(403);
    const limited = await PUT(...request({ body }));
    expect(limited.status).toBe(429);
    const retryAfter = Number(limited.headers.get("retry-after"));
    expect(Number.isInteger(retryAfter) && retryAfter > 0 && retryAfter <= RATE_LIMITS.theme_upload.windowSeconds, String(retryAfter)).toBe(true);

    await db.query("DELETE FROM public.rate_limits WHERE action = 'theme_upload'");
    const before = await snapshot(a.id);
    // PR 7e-2a: the favicon is a space now; the banner (PR 8) and Glass's background (PR 7f) are not yet.
    // PR 7f-2: Glass's background is a space now (theme-glass-background.test.ts); the banner still is not, and
    // neither is a purpose that is no space of the theme (the emails' copy of the logo).
    expect((await put({ space: "banner", body })).status).toBe(400);
    expect((await put({ space: "email_logo", body })).status).toBe(400);
    expect((await put({ query: "?extra=1", body })).status).toBe(400);
    expect((await put({ query: `?draft=${crypto.randomUUID()}`, body })).status).toBe(400);
    expect((await put({ query: `?draft=${crypto.randomUUID()}&updatedAt=2026-12-21T00:00:00Z&draft=${crypto.randomUUID()}`, body })).status).toBe(400);
    expect(await snapshot(a.id)).toEqual(before);
  });

  it("«Quitar» refuses what zod does not take, a session without AAL2 and a stale draft", async () => {
    signIn(a, editorA);
    const data = (await put({ body: await png() })).body.data as { draft: { id: string; updatedAt: string } };
    const ref = { id: data.draft.id, updatedAt: data.draft.updatedAt };
    // PR 7e-2a: the favicon is a space now; the banner (PR 8) is not yet.
    expect(await actions.removeThemeImageAction({ draft: ref, space: "banner" })).toEqual({ success: false, error: t.errors.invalidInput });
    expect(await actions.removeThemeImageAction({ draft: ref, space: "logo_light", extra: 1 })).toEqual({ success: false, error: t.errors.invalidInput });
    signIn(a, editorA, "aal1");
    expect(await actions.removeThemeImageAction({ draft: ref, space: "logo_light" })).toEqual({ success: false, error: t.errors.needsMfa });
    signIn(a, editorA);
    expect(await actions.removeThemeImageAction({ draft: { ...ref, updatedAt: "2026-01-01 00:00:00+00" }, space: "logo_light" })).toEqual({
      success: false,
      error: withId(t.errors.draftChanged),
      stale: true,
    });
    expect((await draftOf(a.id))!.logo_light_file_id).not.toBeNull();
  });
});

describe("the email copy of the logo for light backgrounds (D18, PR 7e-2b)", () => {
  it("only the logo for light backgrounds gets one: the dark logo, the background and the favicon do not", async () => {
    signIn(a, editorA);
    const before = new Set((await files(a.id)).map((f) => f.id));
    const dark = await put({ space: "logo_dark", body: await png() });
    expect(dark.status).toBe(200);
    const darkData = dark.body.data as { draft: { id: string; updatedAt: string }; image: { fileId: string } };
    const background = await put({ space: "login_background", query: refQuery(darkData.draft), body: await png(800, 450) });
    expect(background.status).toBe(200);
    const backgroundData = background.body.data as { draft: { id: string; updatedAt: string } };
    const favicon = await put({ space: "favicon", query: refQuery(backgroundData.draft), body: await png(64, 64) });
    expect(favicon.status).toBe(200);
    const written = (await files(a.id)).filter((f) => !before.has(f.id));
    expect(written.map((f) => f.purpose).sort()).toEqual(["favicon", "login_background", "logo"]);
  });

  it("replacing the light logo soft-deletes the old one and its copy together, by the same person", async () => {
    signIn(a, editorA);
    const before = new Set((await files(a.id)).map((f) => f.id));
    const first = await put({ body: await png(1200, 300) });
    const firstData = first.body.data as { draft: { id: string; updatedAt: string }; image: { fileId: string } };
    const [firstCopy] = await copiesOf(firstData.image.fileId);
    await expectCopy(firstCopy!, 1200, 300);
    expect(firstCopy).toMatchObject({ width: 320, height: 80 });
    const second = await put({ query: refQuery(firstData.draft), body: await png(100, 30) });
    expect(second.status).toBe(200);
    const secondData = second.body.data as { image: { fileId: string } };
    const stored = (await files(a.id)).filter((f) => !before.has(f.id));
    const old = stored.find((f) => f.id === firstData.image.fileId)!;
    expect(old.deleted_at).not.toBeNull();
    const [oldCopy] = await copiesOf(firstData.image.fileId);
    expect(oldCopy).toMatchObject({ deleted_at: old.deleted_at, deleted_by: editorA.userId });
    // The new logo is small: its copy keeps its size (never enlarged).
    const [newCopy] = await copiesOf(secondData.image.fileId);
    await expectCopy(newCopy!, 100, 30);
    expect(newCopy).toMatchObject({ width: 100, height: 30 });
    expect(stored.filter((f) => f.deleted_at === null).map((f) => f.purpose).sort()).toEqual(["email_logo", "logo"]);
  });

  it("when the copy cannot be written, the upload fails with its request id and records nothing", async () => {
    signIn(a, editorA);
    const before = await snapshot(a.id);
    copyFault.put = true;
    const res = await put({ body: await png(600, 200) });
    expect(res.status).toBe(500);
    expect(res.body).toEqual({ success: false, error: withId(ie.failed) });
    expect(await snapshot(a.id)).toEqual(before);
    // The dark logo has no copy: it uploads with the same fault.
    const dark = await put({ space: "logo_dark", body: await png() });
    expect(dark.status).toBe(200);
  });

  it("when the copy cannot be drawn, the failure is the server's (500 with its request id), not the file's, and records nothing", async () => {
    signIn(a, editorA);
    const before = await snapshot(a.id);
    copyFault.sharp = true;
    const res = await put({ body: await png() });
    expect(res.status).toBe(500);
    expect(res.body).toEqual({ success: false, error: withId(ie.failed) });
    expect(await snapshot(a.id)).toEqual(before);
  });

  it("when the copy's row is refused, the logo's row, the draft and the audit entry roll back with it", async () => {
    signIn(a, editorA);
    const before = await snapshot(a.id);
    // Of this tenant alone: other suites may share the database.
    const name = `it_no_copy_${randomBytes(6).toString("hex")}`;
    await db.query(`CREATE FUNCTION public.${name}() RETURNS trigger LANGUAGE plpgsql SET search_path = '' AS
      $fn$ BEGIN RAISE EXCEPTION 'no copy today'; END $fn$`);
    try {
      await db.query(`CREATE TRIGGER ${name} BEFORE INSERT ON public.stored_files FOR EACH ROW
        WHEN (NEW.purpose = 'email_logo' AND NEW.tenant_id = '${a.id}') EXECUTE FUNCTION public.${name}()`);
      const res = await put({ body: await png() });
      expect(res.status).toBe(500);
      expect(res.body.success).toBe(false);
      expect(res.body.error).toContain("Código: req-theme-images");
      expect(JSON.stringify(res.body)).not.toContain("no copy today");
      expect(await snapshot(a.id)).toEqual(before);
    } finally {
      await db.query(`DROP FUNCTION public.${name}() CASCADE`);
    }
    // Without the fault, the same person's upload goes through.
    expect((await put({ body: await png() })).status).toBe(200);
  });

  it("a logo too complex for the email refuses the upload (422) with the message that says how to reduce it and its request id", async () => {
    signIn(a, editorA);
    const before = await snapshot(a.id);
    copyFault.tooComplex = true;
    const res = await put({ body: await png() });
    expect(res.status).toBe(422);
    expect(res.body).toEqual({ success: false, error: withId(ie.emailLogoTooComplex) });
    expect(await snapshot(a.id)).toEqual(before);
  });
});

describe("uploading the favicon (D18, PR 7e-2a)", () => {
  it("stores a square PNG of 32 to 512 px as the draft's favicon, audited, and a WebP as a PNG", async () => {
    signIn(a, editorA);
    // stored_files keeps the earlier cases' files (the app deletes none): only this case's are compared.
    const earlier = new Set((await files(a.id)).map((f) => f.id));
    const res = await put({ space: "favicon", body: await png(64, 64) });
    expect(res.status).toBe(200);
    const data = res.body.data as { draft: { id: string; updatedAt: string; version: number }; image: { fileId: string; sha256: string; width: number } };
    expect(data.image.width).toBe(64);
    expect(await draftOf(a.id)).toMatchObject({ id: data.draft.id, favicon_file_id: data.image.fileId, logo_light_file_id: null });
    expect((res.body.data as { message: string }).message).toBe(t.images.uploaded(t.images.spaces.favicon.label, data.draft.version));
    expect((await files(a.id)).filter((f) => !earlier.has(f.id)).map((f) => ({ id: f.id, purpose: f.purpose, deleted_at: f.deleted_at }))).toEqual([
      { id: data.image.fileId, purpose: "favicon", deleted_at: null },
    ]);
    const entries = await audits(a.id);
    expect(entries).toHaveLength(1);
    expect(entries[0]!.diff).toMatchObject({
      action: "save_draft",
      favicon: [null, data.image.fileId],
      logo_light: [null, null],
      image: { space: "favicon", before: null, after: { id: data.image.fileId, sha256: data.image.sha256 }, before_deleted: false },
    });
    const webp = new Uint8Array(await sharp({ create: { width: 48, height: 48, channels: 4, background: { r: 1, g: 2, b: 3, alpha: 1 } } }).webp().toBuffer());
    const second = await put({ space: "favicon", query: refQuery(data.draft), body: webp, headers: { "content-type": "image/webp" } });
    expect(second.status).toBe(200);
    const { rows } = await db.query<{ content_type: string; width: number }>("SELECT content_type, width FROM public.stored_files WHERE id = $1", [
      (second.body.data as { image: { fileId: string } }).image.fileId,
    ]);
    expect(rows).toEqual([{ content_type: "image/png", width: 48 }]);
    // PR 7e-2a: an SVG is drawn to a PNG too, as large as the space allows (512 px square, whatever size it says);
    // the server keeps no SVG (D75).
    const side = randomInt(32, 129);
    const svg = new TextEncoder().encode(`<svg xmlns="http://www.w3.org/2000/svg" width="${side}" height="${side}"><rect width="${side / 2}" height="${side}" fill="#0ea5e9"/></svg>`);
    const third = await put({ space: "favicon", query: refQuery((second.body.data as { draft: { id: string; updatedAt: string; version: number } }).draft), body: svg, headers: { "content-type": "image/svg+xml" } });
    expect(third.status).toBe(200);
    const drawn = third.body.data as { draft: { id: string; updatedAt: string }; image: { fileId: string } };
    const { rows: svgRows } = await db.query<{ content_type: string; width: number; height: number }>(
      "SELECT content_type, width, height FROM public.stored_files WHERE id = $1",
      [drawn.image.fileId],
    );
    expect(svgRows).toEqual([{ content_type: "image/png", width: 512, height: 512 }]);
    // Published, a new draft saved from no draft keeps the published favicon, as it keeps the logos (theme-admin.ts).
    expect((await actions.publishThemeAction({ id: drawn.draft.id, updatedAt: drawn.draft.updatedAt })).success).toBe(true);
    expect(await actions.saveThemeDraftAction({ draft: null, presetId: "bento", loginBrand: false, glassVariant: "panel", primary: null, secondary: null, font: null })).toMatchObject({ success: true });
    const kept = await draftOf(a.id);
    expect(kept).toMatchObject({ status: "draft", favicon_file_id: drawn.image.fileId });
    expect(kept!.id).not.toBe(drawn.draft.id);
  });

  it("refuses a favicon that is not square, smaller than 32 px, larger than 512 px or over 256 KB, and writes nothing", async () => {
    signIn(a, editorA);
    const before = await snapshot(a.id);
    const notSquare = await put({ space: "favicon", body: await png(64, 32) });
    expect({ status: notSquare.status, body: notSquare.body }).toEqual({ status: 422, body: { success: false, error: ie.not_square } });
    const small = await put({ space: "favicon", body: await png(31, 31) });
    expect({ status: small.status, body: small.body }).toEqual({ status: 422, body: { success: false, error: "La imagen tiene que medir al menos 32 × 32 px. Sube una más grande." } });
    const big = await put({ space: "favicon", body: await png(513, 513) });
    expect({ status: big.status, body: big.body }).toEqual({ status: 422, body: { success: false, error: tooManyPixels("512 × 512 px") } });
    const heavy = await put({ space: "favicon", body: new Uint8Array(262_145) });
    expect({ status: heavy.status, body: heavy.body }).toEqual({ status: 413, body: { success: false, error: TOO_LARGE.favicon } });
    expect(await snapshot(a.id)).toEqual(before);
  });
});

/**
 * PR 7g-1 (the user's condition on answer 13 of 2026-12-25): the browser crops the image before it is sent, and the
 * server takes that on nobody's word. A file sent in a cropped one's place, with its header and its name, is refused
 * in every space for the same reason and with the same status as one that never went through the crop (PR 7e).
 */
describe("a file sent in place of the cropped one (PR 7g-1)", () => {
  const SPACES = [
    { space: "logo_light", most: 1_048_576, box: [2000, 2000] },
    { space: "logo_dark", most: 1_048_576, box: [2000, 2000] },
    { space: "favicon", most: 262_144, box: [512, 512] },
    { space: "login_background", most: 4_194_304, box: [3840, 2160] },
    { space: "glass_background", most: 4_194_304, box: [3840, 2160] },
  ] as const;

  const flat = (width: number, height: number) =>
    sharp({ create: { width, height, channels: 3, background: { r: randomInt(0, 256), g: randomInt(0, 256), b: randomInt(0, 256) } } });

  it.each(SPACES)("is refused in $space: another type, too heavy, too many pixels, a dangerous SVG or an animated WebP; nothing is written", async ({ space, most, box: [width, height] }) => {
    signIn(a, editorA);
    const before = await snapshot(a.id);
    // As the crop sends it: a WebP, or a PNG for the favicon.
    const sent = { "content-type": space === "favicon" ? "image/png" : "image/webp" };
    const tampered = (body: Uint8Array) => put({ space, body, headers: sent });
    const n = randomInt(1, 1e6);

    // Another type under the header of the crop's.
    const jpeg = new Uint8Array(await flat(64, 64).jpeg().toBuffer());
    for (const [name, body] of [
      ["a GIF", new TextEncoder().encode(`GIF89a${randomBytes(64).toString("hex")}`)],
      ["a JPEG", jpeg],
      ["a page", new TextEncoder().encode(`<!doctype html><html><body><script>alert(${n})</script></body></html>`)],
    ] as const) {
      expect(await tampered(body), name).toMatchObject({ status: 415, body: { success: false, error: ie.unsupported_type } });
    }
    // The first bytes of a WebP and nothing a decoder can read.
    const broken = new Uint8Array([...new TextEncoder().encode("RIFF"), 0, 1, 0, 0, ...new TextEncoder().encode("WEBPVP8 "), ...randomBytes(200)]);
    expect(await tampered(broken), "a broken WebP").toMatchObject({ status: 422, body: { success: false, error: ie.unreadable } });

    expect(await tampered(new Uint8Array(most + 1)), "one byte over the limit").toMatchObject({ status: 413, body: { success: false, error: TOO_LARGE[space] } });
    const wide = new Uint8Array(await flat(width + 1, height).png({ compressionLevel: 9 }).toBuffer());
    expect(await tampered(wide), "a column over the box").toMatchObject({ status: 422, body: { success: false, error: tooManyPixels(`${width} × ${height} px`) } });

    await db.query("DELETE FROM public.rate_limits WHERE action = 'theme_upload'");
    const svg = (inner: string, attributes = "") => new TextEncoder().encode(`<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64" ${attributes}>${inner}</svg>`);
    for (const [name, body] of [
      ["a script", svg(`<script>fetch("/api/${n}")</script><rect width="10" height="10"/>`)],
      ["an event handler", svg(`<rect width="10" height="10"/>`, `onload="alert(${n})"`)],
      ["an image from another site", svg(`<image href="https://evil.example/${n}.png" width="10" height="10"/>`)],
    ] as const) {
      expect(await tampered(body), name).toMatchObject({ status: 422, body: { success: false, error: ie.unsafe_svg } });
    }
    const frames = await Promise.all([0, 1].map(() => flat(48, 48).png().toBuffer()));
    const animated = new Uint8Array(await sharp(frames, { join: { animated: true } }).webp().toBuffer());
    expect(await tampered(animated), "an animated WebP").toMatchObject({
      status: 422,
      body: { success: false, error: "Las imágenes animadas no se aceptan. Sube una imagen fija, por ejemplo en PNG o JPEG." },
    });
    if (space === "favicon") {
      const oblong = new Uint8Array(await flat(64, 63).png().toBuffer());
      expect(await tampered(oblong), "not the square the crop keeps").toMatchObject({ status: 422, body: { success: false, error: ie.not_square } });
    }
    expect(await snapshot(a.id)).toEqual(before);

    // What the crop really sends goes through, encoded again by the server: the note it carries here is not kept.
    const kept = flat(64, 64).withExif({ IFD0: { Copyright: `nota ${randomInt(1e6)}` } });
    const good = new Uint8Array(await (space === "favicon" ? kept.png() : kept.webp({ quality: 92 })).toBuffer());
    const stored = await tampered(good);
    expect(stored.status, "the crop's own file").toBe(200);
    const { image } = stored.body.data as { image: { width: number; height: number; sha256: string } };
    expect(image).toMatchObject({ width: 64, height: 64 });
    expect(image.sha256, "it is written again by the server, not kept as it came").not.toBe(createHash("sha256").update(good).digest("hex"));
  });
});

/**
 * PR 7g-2 (the user's decisions of 2026-12-25 and 2026-12-26): no space takes an animated image, whatever its format,
 * nor an SVG that draws nothing. The server says so from the bytes, whatever the browser did first, and writes nothing.
 */
describe("an animated image, or an SVG that comes out empty (PR 7g-2)", () => {
  const ANIMATED = "Las imágenes animadas no se aceptan. Sube una imagen fija, por ejemplo en PNG o JPEG.";
  const BLANK =
    "La imagen quedó vacía: el SVG sale todo transparente o todo de un mismo color, sin ningún dibujo. Revisa que el dibujo se vea, expórtalo de nuevo y vuelve a subirlo, o súbelo en PNG.";
  const SPACES = ["logo_light", "logo_dark", "favicon", "login_background", "glass_background"] as const;

  /** Every object the tenant has in Storage: a refused file leaves none behind. */
  const objects = async () => (await db.query<{ name: string }>("SELECT name FROM storage.objects WHERE name LIKE '%' || $1 || '%' ORDER BY name", [a.id])).rows;

  async function refused(space: (typeof SPACES)[number], name: string, body: Buffer, type: string, error: string) {
    // The person's bucket holds 10 uploads and these are more.
    await db.query("DELETE FROM public.rate_limits WHERE action = 'theme_upload'");
    const answer = await put({ space, body: new Uint8Array(body), headers: { "content-type": type } });
    expect({ status: answer.status, body: answer.body }, `${space}: ${name}`).toEqual({ status: 422, body: { success: false, error } });
  }

  it.each(SPACES)("is refused in %s with its own words, and nothing is written: no file, no version, no entry", async (space) => {
    signIn(a, editorA);
    const before = { ...(await snapshot(a.id)), objects: await objects() };
    const pngs = {
      "a PNG of two frames": animatedPng(),
      "one that says so after 100 KB of text": animatedPng([64, 64], [pngText("a".repeat(100_000))]),
      "a damaged animation": pngWith([pngChunk("acTL", u32(2), true)]),
    };
    // Its header says another type: what counts is what the file holds.
    for (const [name, body] of Object.entries(pngs)) await refused(space, name, body, "image/webp", ANIMATED);
    for (const [name, body] of Object.entries(ANIMATED_SVGS)) await refused(space, name, body, "image/svg+xml", ANIMATED);
    const frames = await Promise.all(["#f00", "#00f"].map((background) => sharp({ create: { width: 48, height: 48, channels: 3, background } }).png().toBuffer()));
    await refused(space, "a WebP of two frames", await sharp(frames, { join: { animated: true } }).webp().toBuffer(), "image/webp", ANIMATED);
    for (const [name, body] of Object.entries(EMPTY_SVGS)) {
      await refused(space, name, body, "image/svg+xml", space === "favicon" && name.includes("softened") ? ie.not_square : BLANK);
    }
    expect({ ...(await snapshot(a.id)), objects: await objects() }).toEqual(before);
  });

  it.each(SPACES)("a still one is stored in %s: a PNG with those letters in a text or after its pixels, and an SVG of one color over a clear canvas", async (space) => {
    signIn(a, editorA);
    let query = "";
    for (const [name, body, type] of [
      ["the letters in a text", pngWith([pngText("acTL")]), "image/png"],
      ["an animation chunk after the pixels", pngWith([], [acTL()]), "image/png"],
      ["one color over a clear canvas", STILL_SVGS["one color over a transparent canvas"]!, "image/svg+xml"],
    ] as const) {
      const answer = await put({ space, query, body: new Uint8Array(body), headers: { "content-type": type } });
      expect(answer.status, name).toBe(200);
      const { draft, image } = answer.body.data as { draft: { id: string; updatedAt: string }; image: { fileId: string } };
      query = refQuery(draft);
      const { rows } = await db.query<{ key: string; content_type: string }>("SELECT key, content_type FROM public.stored_files WHERE id = $1", [image.fileId]);
      expect(rows, name).toMatchObject([{ content_type: "image/png" }]);
      expect((await objects()).map((object) => object.name), "the check above sees what an upload leaves in Storage").toContain(rows[0]!.key);
      const stored = Buffer.from((await store.getBytes(rows[0]!.key))!);
      const { channels, isOpaque } = await sharp(stored).stats();
      if (type === "image/svg+xml") {
        expect(isOpaque, "its canvas stays clear").toBe(false);
        expect(channels.slice(0, 3).map((c) => c.max), "its one color, black").toEqual([0, 0, 0]);
        expect(channels[3]!.max).toBe(255);
      } else {
        expect(channels.slice(0, 3).map((c) => Math.round(c.mean)), "its own pixels, red").toEqual([255, 0, 0]);
      }
    }
  });
});
