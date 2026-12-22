import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import pg from "pg";
import sharp from "sharp";
import { createObjectStore, storageConfigFromEnv } from "@scaliahr/storage";
import { integrationEnv } from "./helpers/env";
import { TestWorld, type TestTenant, type TestUser } from "./helpers/world";

/**
 * D18 (Phase 11, PR 7e-2a): GET /api/brand/<id>/<sha256>, the bar's logos and the favicon, against the local
 * database and Storage. Any session of the tenant (AAL1 or AAL2) reads the published version's logos and favicon;
 * every other request gets the same empty 404, whatever the reason: another tenant's session (the user's answer
 * 9: the tenant is the session's, and another tenant reads what a file that does not exist reads), a draft's or a
 * retired version's file, the login's background, another hash, a deleted file, a suspended tenant, no session
 * or a token without a tenant. Bytes that differ from the row are a 500 logged with the request id. The images
 * are generated at run time; the limiter's 429 and its fail-open are in rate-limit.test.ts and
 * theme/brand-route.test.ts.
 */

const env = integrationEnv();
process.env.DATABASE_URL = env.prismaAppDbUrl;

const mockGetClaims = vi.fn();
const mockReportError = vi.fn();
vi.mock("server-only", () => ({}));
vi.mock("@/lib/supabase/claims", () => ({ getClaims: (...args: unknown[]) => mockGetClaims(...args) }));
vi.mock("@/lib/log/request-context", () => ({ requestContext: async () => ({ requestId: "req-brand" }) }));
vi.mock("@/lib/log/report", () => ({ reportError: (...args: unknown[]) => mockReportError(...args) }));
vi.mock("next/headers", () => ({ headers: async () => new Headers({ "user-agent": "vitest-brand", "x-forwarded-for": "203.0.113.76" }) }));
vi.mock("react", async () => {
  const actual = await vi.importActual<typeof import("react")>("react");
  return { ...actual, cache: (fn: (...a: unknown[]) => unknown) => fn };
});

const { GET } = await import("@/app/api/brand/[fileId]/[sha256]/route");
const { storeObject, recordStoredFile, StoredFileCorrupt } = await import("@/lib/storage/store");
const { asSession } = await import("@/lib/workflows/engine");

const db = new pg.Client({ connectionString: env.dbUrl });
const world = new TestWorld(env, db);
const store = createObjectStore(storageConfigFromEnv(process.env));

let a: TestTenant;
let b: TestTenant;
/** Every key this suite wrote to the bucket, removed at the end. */
const writtenKeys: string[] = [];

const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const scope = (tenant: TestTenant, user: TestUser) => ({ userId: user.authId, tenantId: tenant.id, aal: "aal2" as const });

function png(width: number, height: number): Promise<Buffer> {
  const [r, g, bl] = randomBytes(3);
  return sharp({ create: { width, height, channels: 3, background: { r: r!, g: g!, b: bl! } } }).png().toBuffer();
}

interface Stored {
  id: string;
  sha256: string;
  key: string;
  byteSize: number;
}

/** A file of the tenant, stored and recorded by its administrator, as the upload route does. */
async function stored(tenant: TestTenant, purpose: "logo" | "favicon" | "login_background"): Promise<Stored> {
  const bytes = purpose === "favicon" ? await png(64, 64) : await png(120, 40);
  const staged = await storeObject({ tenantId: tenant.id, purpose, bytes });
  writtenKeys.push(staged.key);
  await asSession(scope(tenant, tenant.admin), (tx) => recordStoredFile(tx, staged));
  return { id: staged.id, sha256: staged.sha256, key: staged.key, byteSize: staged.byteSize };
}

interface Files {
  logo_light_file_id?: string | null;
  logo_dark_file_id?: string | null;
  favicon_file_id?: string | null;
  login_background_file_id?: string | null;
}

/** A draft of the tenant with these files, written by its administrator at AAL2; its id and updated_at. */
async function draft(tenant: TestTenant, files: Files): Promise<{ id: string; updatedAt: string }> {
  const [row] = await asSession(scope(tenant, tenant.admin), (tx) =>
    tx.$queryRaw<{ id: string; updated_at: string }[]>`
      INSERT INTO public.theme_versions (tenant_id, preset_id, logo_light_file_id, logo_dark_file_id, favicon_file_id, login_background_file_id)
      VALUES (${tenant.id}::uuid, 'soft', ${files.logo_light_file_id ?? null}::uuid, ${files.logo_dark_file_id ?? null}::uuid,
        ${files.favicon_file_id ?? null}::uuid, ${files.login_background_file_id ?? null}::uuid)
      RETURNING id::text AS id, updated_at::text AS updated_at`,
  );
  return { id: row!.id, updatedAt: row!.updated_at };
}

async function publish(tenant: TestTenant, ref: { id: string; updatedAt: string }): Promise<void> {
  await asSession(scope(tenant, tenant.admin), (tx) =>
    tx.$queryRaw`SELECT public.theme_publish(${ref.id}::uuid, ${ref.updatedAt}::timestamptz)::text AS version`,
  );
}

function signIn(tenant: TestTenant | null, user: TestUser, aal: "aal1" | "aal2" = "aal2", step: "none" | "mfa" | "password" = "none") {
  mockGetClaims.mockResolvedValue({
    userId: user.authId,
    email: user.email,
    tenantId: step === "none" ? (tenant?.id ?? null) : null,
    appRole: null,
    aal: step === "mfa" ? "aal1" : aal,
    mfaStep: step === "mfa",
    passwordChange: step === "password",
    expiresAt: Math.floor(Date.now() / 1000) + 3600,
  });
}

async function get(fileId: string, hash: string, { site = "same-origin" as string | null, query = "" } = {}): Promise<Response> {
  const request = new Request(new URL(`/api/brand/${fileId}/${hash}${query}`, "http://localhost:3000"), {
    headers: site ? { "sec-fetch-site": site } : {},
  });
  return GET(request, { params: Promise.resolve({ fileId, sha256: hash }) });
}

/** The 404 every refusal answers, as the first one gave it: the status, every header and the empty body. */
let reference: { status: number; headers: Record<string, string>; body: string } | null = null;

async function expectNotFound(response: Response, why: string) {
  const seen = { status: response.status, headers: Object.fromEntries(response.headers), body: await response.text() };
  expect(seen, why).toEqual({ status: 404, headers: { "cache-control": "private, no-store" }, body: "" });
  reference ??= seen;
  expect(seen, why).toEqual(reference);
}

async function expectServed(response: Response, file: Stored, why: string) {
  expect(response.status, why).toBe(200);
  expect(sha256(new Uint8Array(await response.arrayBuffer())), why).toBe(file.sha256);
  expect(Object.fromEntries(response.headers), why).toEqual({
    "cache-control": "private, max-age=31536000, immutable",
    "content-type": "image/png",
    "content-length": String(file.byteSize),
    "content-disposition": "inline",
    "x-content-type-options": "nosniff",
    "cross-origin-resource-policy": "same-origin",
    "content-security-policy": "default-src 'none'; sandbox",
  });
}

let light: Stored;
let dark: Stored;
let favicon: Stored;
let background: Stored;
let draftLogo: Stored;
let other: Stored;

beforeAll(async () => {
  await db.connect();
  a = await world.createTenant();
  b = await world.createTenant();
  for (const tenant of [a, b]) {
    await world.grantRoleTo(tenant.id, await world.createCustomRole(tenant.id, [["admin.manage_theme", "edit"]], "self"), tenant.admin.userId);
  }
  light = await stored(a, "logo");
  dark = await stored(a, "logo");
  favicon = await stored(a, "favicon");
  background = await stored(a, "login_background");
  await publish(a, await draft(a, { logo_light_file_id: light.id, logo_dark_file_id: dark.id, favicon_file_id: favicon.id, login_background_file_id: background.id }));
  draftLogo = await stored(a, "logo");
  await draft(a, { logo_light_file_id: draftLogo.id, logo_dark_file_id: dark.id, favicon_file_id: favicon.id });
  // b has a brand of its own: its session reads its files, never a's.
  other = await stored(b, "logo");
  await publish(b, await draft(b, { logo_light_file_id: other.id }));
});

afterAll(async () => {
  try {
    for (const key of writtenKeys) await store.delete(key);
    await world.cleanup();
  } finally {
    await db.end();
  }
});

describe("GET /api/brand/<id>/<sha256> (D18, PR 7e-2a)", () => {
  it("serves the published logos and favicon to any session of the tenant, at AAL1 or AAL2, without the opt-in", async () => {
    for (const [user, aal] of [
      [a.employee, "aal1"],
      [a.employee, "aal2"],
      [a.admin, "aal2"],
    ] as const) {
      signIn(a, user, aal);
      for (const file of [light, dark, favicon]) await expectServed(await get(file.id, file.sha256), file, `${aal}, ${file.id}`);
    }
    signIn(b, b.employee, "aal1");
    await expectServed(await get(other.id, other.sha256), other, "b's own logo");
    // A request without Sec-Fetch-Site (an older browser), or typed in the address bar, is served too.
    signIn(a, a.employee, "aal1");
    await expectServed(await get(favicon.id, favicon.sha256, { site: null }), favicon, "no Sec-Fetch-Site");
    await expectServed(await get(favicon.id, favicon.sha256, { site: "none" }), favicon, "the address bar");
    // The id in capitals is the same file.
    await expectServed(await get(favicon.id.toUpperCase(), favicon.sha256), favicon, "the id in capitals");
  });

  it("answers another tenant's session with the same 404 as a file that does not exist", async () => {
    signIn(a, a.employee, "aal1");
    await expectNotFound(await get(randomUUID(), randomBytes(32).toString("hex")), "a file that does not exist");
    signIn(b, b.employee, "aal1");
    for (const file of [light, dark, favicon]) await expectNotFound(await get(file.id, file.sha256), `b reads a's ${file.id}`);
    signIn(b, b.admin, "aal2");
    await expectNotFound(await get(favicon.id, favicon.sha256), "b's administrator at AAL2");
    signIn(a, a.admin, "aal2");
    await expectNotFound(await get(other.id, other.sha256), "a reads b's logo");
  });

  it("answers the same 404 for a draft's file, the login's background, another hash and a malformed path", async () => {
    signIn(a, a.admin, "aal2");
    await expectNotFound(await get(draftLogo.id, draftLogo.sha256), "only the draft names it");
    await expectNotFound(await get(background.id, background.sha256), "the login's background");
    await expectNotFound(await get(light.id, dark.sha256), "another file's hash");
    await expectNotFound(await get(light.id, randomBytes(32).toString("hex")), "another hash");
    await expectNotFound(await get(light.id, light.sha256.toUpperCase()), "the hash in capitals");
    await expectNotFound(await get(light.id, light.sha256.slice(1)), "a hash too short");
    await expectNotFound(await get("not-a-uuid", light.sha256), "not a file id");
    await expectNotFound(await get(light.id, light.sha256, { query: "?v=1" }), "a query");
    await expectNotFound(await get(light.id, light.sha256, { site: "cross-site" }), "another site");
    await expectNotFound(await get(light.id, light.sha256, { site: "same-site" }), "a sibling subdomain");
  });

  it("answers the same 404 without a session, for a step token, and for a token without a tenant", async () => {
    mockGetClaims.mockResolvedValue(null);
    await expectNotFound(await get(light.id, light.sha256), "no session");
    signIn(a, a.employee, "aal1", "mfa");
    await expectNotFound(await get(light.id, light.sha256), "the MFA step");
    signIn(a, a.employee, "aal1", "password");
    await expectNotFound(await get(light.id, light.sha256), "the password change");
    signIn(null, a.employee, "aal2");
    await expectNotFound(await get(light.id, light.sha256), "a token without a tenant");
  });

  it("answers the same 404 for a suspended tenant and for a deleted file", async () => {
    signIn(a, a.employee, "aal2");
    await db.query("UPDATE public.tenants SET suspended_at = now() WHERE id = $1", [a.id]);
    try {
      await expectNotFound(await get(light.id, light.sha256), "a suspended tenant");
    } finally {
      await db.query("UPDATE public.tenants SET suspended_at = NULL WHERE id = $1", [a.id]);
    }
    await expectServed(await get(light.id, light.sha256), light, "active again");
    // A named file cannot be deleted (stored_file_guard): the row is forced here, with the triggers off, as postgres.
    await db.query("BEGIN");
    try {
      await db.query("SET LOCAL session_replication_role = replica");
      await db.query("UPDATE public.stored_files SET deleted_at = now(), deleted_by = $2 WHERE id = $1", [dark.id, a.admin.userId]);
      await db.query("COMMIT");
    } catch (error) {
      await db.query("ROLLBACK");
      throw error;
    }
    try {
      await expectNotFound(await get(dark.id, dark.sha256), "a deleted file");
    } finally {
      await db.query("BEGIN");
      await db.query("SET LOCAL session_replication_role = replica");
      await db.query("UPDATE public.stored_files SET deleted_at = NULL, deleted_by = NULL WHERE id = $1", [dark.id]);
      await db.query("COMMIT");
    }
  });

  it("answers the same 404 for a retired version's file once another version is published", async () => {
    const newer = await stored(a, "favicon");
    const { rows } = await db.query<{ id: string; updated_at: string }>(
      "SELECT id::text AS id, updated_at::text AS updated_at FROM public.theme_versions WHERE tenant_id = $1 AND status = 'draft'",
      [a.id],
    );
    await asSession(scope(a, a.admin), (tx) => tx.$executeRaw`UPDATE public.theme_versions SET favicon_file_id = ${newer.id}::uuid WHERE id = ${rows[0]!.id}::uuid`);
    const now = await db.query<{ updated_at: string }>("SELECT updated_at::text AS updated_at FROM public.theme_versions WHERE id = $1", [rows[0]!.id]);
    await publish(a, { id: rows[0]!.id, updatedAt: now.rows[0]!.updated_at });
    signIn(a, a.employee, "aal1");
    await expectNotFound(await get(favicon.id, favicon.sha256), "the retired favicon");
    await expectNotFound(await get(light.id, light.sha256), "the retired logo");
    await expectServed(await get(newer.id, newer.sha256), newer, "the new favicon");
    await expectServed(await get(draftLogo.id, draftLogo.sha256), draftLogo, "the draft's logo, now published");
  });

  it("answers 500 with the request id logged when the bytes do not match the row", async () => {
    signIn(a, a.employee, "aal1");
    await store.put(dark.key, await png(120, 40), "image/png");
    mockReportError.mockClear();
    const response = await get(dark.id, dark.sha256);
    expect({ status: response.status, headers: Object.fromEntries(response.headers), body: await response.text() }).toEqual({
      status: 500,
      headers: { "cache-control": "private, no-store" },
      body: "",
    });
    expect(mockReportError).toHaveBeenCalledWith("storage.session_brand_read", expect.any(StoredFileCorrupt), {
      requestId: "req-brand",
    });
  });
});
