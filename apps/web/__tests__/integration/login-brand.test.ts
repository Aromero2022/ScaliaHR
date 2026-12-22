import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import pg from "pg";
import sharp from "sharp";
import { createObjectStore, storageConfigFromEnv } from "@scaliahr/storage";
import { integrationEnv } from "./helpers/env";
import { TestWorld, type TestTenant, type TestUser } from "./helpers/world";

/**
 * D18 (Phase 11, PR 7c): a subdomain's brand before any session, against the local database and the local Storage
 * (the user's answers 1, 3, 6 and 7).
 * - getLoginBrand(host): the published version's preset, logos and background (since PR 7d, its colors and font too),
 *   with the company's name, only when
 *   the host is the subdomain of an active tenant whose published version has the opt-in. Without the opt-in, with
 *   the tenant suspended, with nothing published, on a subdomain that does not exist and on the app host: no brand.
 * - GET /login/brand/<fileId>/<sha256>: that version's file with its bytes, private for a year and immutable; every
 *   other request the same 404 (another tenant's file, a file the version does not name, a wrong hash, a host
 *   without a brand, a query string, a request from another site).
 * The files are stored through lib/storage, as 7e's upload will; every image is generated at run time.
 */

const env = integrationEnv();
process.env.DATABASE_URL = env.prismaAppDbUrl;

const mockGetClaims = vi.fn(async () => null);
vi.mock("server-only", () => ({}));
vi.mock("@/lib/supabase/claims", () => ({ getClaims: () => mockGetClaims() }));
vi.mock("@/lib/log/request-context", () => ({ requestContext: async () => ({ requestId: "req-login-brand" }) }));
vi.mock("next/headers", () => ({ headers: async () => new Headers({ "user-agent": "vitest-brand", "x-forwarded-for": "203.0.113.82" }) }));
vi.mock("react", async () => {
  const actual = await vi.importActual<typeof import("react")>("react");
  return { ...actual, cache: (fn: (...a: unknown[]) => unknown) => fn };
});

const { storeObject, recordStoredFile } = await import("@/lib/storage/store");
const { asSession } = await import("@/lib/workflows/engine");
const { getLoginBrand } = await import("@/lib/theme/login-brand");
const { appHost } = await import("@/lib/tenant/host");
const { GET } = await import("@/app/login/brand/[fileId]/[sha256]/route");
const { prisma } = await import("@/lib/db/tenant-client");

const db = new pg.Client({ connectionString: env.dbUrl });
await db.connect();
const world = new TestWorld(env, db);
const store = createObjectStore(storageConfigFromEnv(process.env));
const writtenKeys: string[] = [];

const base = appHost();
const hostOf = (tenant: TestTenant) => `${tenant.slug}.${base}:3000`;
const scope = (tenant: TestTenant, user: TestUser) => ({ userId: user.authId, tenantId: tenant.id, aal: "aal2" as const });
const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

interface Stored {
  id: string;
  sha256: string;
  bytes: Uint8Array;
}

function png(width: number, height: number): Promise<Buffer> {
  const [r, g, b] = randomBytes(3);
  return sharp({ create: { width, height, channels: 3, background: { r: r!, g: g!, b: b! } } }).png().toBuffer();
}

/** A file of the tenant, stored and recorded by its theme editor through lib/storage. */
async function storeFile(tenant: TestTenant, editor: TestUser, purpose: "logo" | "login_background" | "favicon"): Promise<Stored> {
  // PR 7e-2a: a favicon is square (stored_files_limits_check).
  const staged = await storeObject({ tenantId: tenant.id, purpose, bytes: purpose === "favicon" ? await png(64, 64) : await png(64, 32) });
  writtenKeys.push(staged.key);
  await asSession(scope(tenant, editor), (tx) => recordStoredFile(tx, staged));
  const { rows } = await db.query<{ sha256: string }>("SELECT sha256 FROM public.stored_files WHERE id = $1", [staged.id]);
  const bytes = await store.getBytes(staged.key);
  return { id: staged.id, sha256: rows[0]!.sha256, bytes: bytes! };
}

/** A draft with these values, published through theme_publish, by the tenant's editor (prisma_app, AAL2). */
async function publish(
  tenant: TestTenant,
  editor: TestUser,
  values: {
    preset: string;
    loginBrand: boolean;
    light?: string | null;
    dark?: string | null;
    background?: string | null;
    favicon?: string | null;
    primary?: string | null;
    secondary?: string | null;
    font?: string | null;
  },
): Promise<void> {
  await asSession(scope(tenant, editor), async (tx) => {
    const rows = await tx.$queryRaw<{ id: string; updated_at: string }[]>`
      INSERT INTO public.theme_versions (tenant_id, preset_id, login_brand, logo_light_file_id, logo_dark_file_id, login_background_file_id,
                                         favicon_file_id, primary_color, secondary_color, font_id)
      VALUES (${tenant.id}::uuid, ${values.preset}, ${values.loginBrand}, ${values.light ?? null}::uuid, ${values.dark ?? null}::uuid,
              ${values.background ?? null}::uuid, ${values.favicon ?? null}::uuid, ${values.primary ?? null}, ${values.secondary ?? null},
              ${values.font ?? null})
      RETURNING id::text, updated_at::text`;
    await tx.$queryRaw`SELECT public.theme_publish(${rows[0]!.id}::uuid, ${rows[0]!.updated_at}::timestamptz)`;
  });
}

function request(host: string, path: string, site: string | null = "same-origin"): [Request, { params: Promise<{ fileId: string; sha256: string }> }] {
  const headers = new Headers({ host });
  if (site) headers.set("sec-fetch-site", site);
  const [, , , fileId = "", hash = ""] = new URL(`http://${host}${path}`).pathname.split("/");
  return [new Request(`http://${host}${path}`, { headers }), { params: Promise.resolve({ fileId, sha256: hash.split("?")[0]! }) }];
}

async function fetchBrand(host: string, path: string, site: string | null = "same-origin"): Promise<Response> {
  return GET(...request(host, path, site));
}

let a: TestTenant;
let b: TestTenant;
let c: TestTenant;
const editors = new Map<string, TestUser>();
let light: Stored;
let dark: Stored;
let background: Stored;
let unnamed: Stored;
let favicon: Stored;
let bLogo: Stored;
let bFavicon: Stored;
let cLogo: Stored;

beforeAll(async () => {
  [a, b, c] = [await world.createTenant(), await world.createTenant(), await world.createTenant()];
  for (const tenant of [a, b, c]) {
    const editor = await world.addMember(tenant.id, "employee");
    await world.grantRoleTo(tenant.id, await world.createCustomRole(tenant.id, [["admin.manage_theme", "edit"]], "self"), editor.userId);
    editors.set(tenant.id, editor);
  }
  const ea = editors.get(a.id)!;
  [light, dark, background, unnamed, favicon] = [
    await storeFile(a, ea, "logo"),
    await storeFile(a, ea, "logo"),
    await storeFile(a, ea, "login_background"),
    await storeFile(a, ea, "logo"),
    await storeFile(a, ea, "favicon"),
  ];
  await publish(a, ea, {
    preset: "soft",
    loginBrand: true,
    light: light.id,
    dark: dark.id,
    background: background.id,
    favicon: favicon.id,
    primary: "#0f766e",
    secondary: "#1f2a44",
    font: "source-sans-3",
  });
  // b publishes a logo without the opt-in; c has the opt-in and is then suspended.
  bLogo = await storeFile(b, editors.get(b.id)!, "logo");
  bFavicon = await storeFile(b, editors.get(b.id)!, "favicon");
  // Without the opt-in, its colors, font and favicon stay off the login too.
  await publish(b, editors.get(b.id)!, { preset: "midnight", loginBrand: false, light: bLogo.id, favicon: bFavicon.id, primary: "#7e22ce", font: "inter" });
  cLogo = await storeFile(c, editors.get(c.id)!, "logo");
  await publish(c, editors.get(c.id)!, { preset: "bento", loginBrand: true, light: cLogo.id });
  await db.query("UPDATE public.tenants SET suspended_at = now() WHERE id = $1", [c.id]);
}, 180_000);

afterAll(async () => {
  try {
    for (const key of writtenKeys) await store.delete(key);
    await world.cleanup();
  } finally {
    await Promise.all([db.end(), prisma.$disconnect()]);
  }
});

const path = (file: Stored) => `/login/brand/${file.id}/${file.sha256}`;

describe("getLoginBrand: a subdomain's published brand (D18, PR 7c)", () => {
  it("reads the published preset, both logos, the background, the colors and the font, with the company's name", async () => {
    const { rows } = await db.query<{ name: string }>("SELECT name FROM public.tenants WHERE id = $1", [a.id]);
    expect(await getLoginBrand(hostOf(a))).toEqual({
      tenantName: rows[0]!.name,
      presetId: "soft",
      logoLight: path(light),
      logoDark: path(dark),
      background: path(background),
      // PR 7e-2a: the published favicon, by /login/brand, with the opt-in.
      favicon: path(favicon),
      theme: { primary: "#0f766e", secondary: "#1f2a44", font: "source-sans-3" },
    });
    // PR 7d-1: a live draft with other colors and font changes nothing on the login; only the published version shows.
    const ea = editors.get(a.id)!;
    const draft = await asSession(scope(a, ea), async (tx) =>
      (
        await tx.$queryRaw<{ id: string; updated_at: string }[]>`
          INSERT INTO public.theme_versions (tenant_id, preset_id, login_brand, primary_color, secondary_color, font_id)
          VALUES (${a.id}::uuid, 'bento', true, '#1d4ed8', '#5b2333', 'atkinson-hyperlegible')
          RETURNING id::text, updated_at::text`
      )[0]!,
    );
    try {
      expect((await getLoginBrand(hostOf(a)))?.theme).toEqual({ primary: "#0f766e", secondary: "#1f2a44", font: "source-sans-3" });
      expect((await getLoginBrand(hostOf(a)))?.presetId).toBe("soft");
    } finally {
      await asSession(scope(a, ea), async (tx) => tx.$queryRaw`SELECT public.theme_discard_draft(${draft.id}::uuid, ${draft.updated_at}::timestamptz)`);
    }
  });

  it("is no brand without the opt-in, for a suspended tenant, a subdomain that does not exist and the app host", async () => {
    expect(await getLoginBrand(hostOf(b))).toBeNull();
    expect(await getLoginBrand(hostOf(c))).toBeNull();
    expect(await getLoginBrand(`no-such-${randomUUID().slice(0, 8)}.${base}:3000`)).toBeNull();
    expect(await getLoginBrand(`${base}:3000`)).toBeNull();
    expect(await getLoginBrand(null)).toBeNull();
    // A label that is not a slug reads nothing either.
    expect(await getLoginBrand(`A.B.${base}`)).toBeNull();
  });
});

describe("GET /login/brand/<fileId>/<sha256> (D18, PR 7c)", () => {
  it("serves each file of the published version with its bytes, private for a year and immutable", async () => {
    for (const file of [light, dark, background, favicon]) {
      for (const site of ["same-origin", "none", null]) {
        const response = await fetchBrand(hostOf(a), path(file), site);
        expect(response.status, `${file.id} ${site}`).toBe(200);
        expect(new Uint8Array(await response.arrayBuffer())).toEqual(new Uint8Array(file.bytes));
        expect(sha256(file.bytes)).toBe(file.sha256);
        expect(Object.fromEntries(response.headers)).toMatchObject({
          "cache-control": "private, max-age=31536000, immutable",
          "content-type": "image/png",
          "content-length": String(file.bytes.byteLength),
          "content-disposition": "inline",
          "x-content-type-options": "nosniff",
          "cross-origin-resource-policy": "same-origin",
          "content-security-policy": "default-src 'none'; sandbox",
        });
      }
    }
  });

  it("answers the same 404 to every other request, and stores none of them", async () => {
    const refused: [string, string, string | null][] = [
      // Another site embedding it.
      [hostOf(a), path(light), "cross-site"],
      [hostOf(a), path(light), "same-site"],
      // A query string.
      [hostOf(a), `${path(light)}?v=1`, "same-origin"],
      // A file of a that the published version does not name.
      [hostOf(a), path(unnamed), "same-origin"],
      // The right id with another hash.
      [hostOf(a), `/login/brand/${light.id}/${dark.sha256}`, "same-origin"],
      // Another tenant's file on a's subdomain, and a's file on b's.
      [hostOf(a), path(bLogo), "same-origin"],
      [hostOf(b), path(light), "same-origin"],
      // PR 7e-2a: b's published favicon, without the opt-in, on its own subdomain and on a's.
      [hostOf(b), path(bFavicon), "same-origin"],
      [hostOf(a), path(bFavicon), "same-origin"],
      // b's own logo: published without the opt-in.
      [hostOf(b), path(bLogo), "same-origin"],
      // c's own logo: c is suspended.
      [hostOf(c), path(cLogo), "same-origin"],
      // A subdomain that does not exist, and the app host.
      [`no-such-${randomUUID().slice(0, 8)}.${base}:3000`, path(light), "same-origin"],
      [`${base}:3000`, path(light), "same-origin"],
      // Not an id, not a hash.
      [hostOf(a), `/login/brand/not-a-uuid/${light.sha256}`, "same-origin"],
      [hostOf(a), `/login/brand/${light.id}/${light.sha256.toUpperCase()}`, "same-origin"],
    ];
    for (const [host, target, site] of refused) {
      const response = await fetchBrand(host, target, site);
      expect(response.status, `${host} ${target} ${site}`).toBe(404);
      expect(response.headers.get("cache-control")).toBe("private, no-store");
      expect(await response.text()).toBe("");
    }
  });

  it("stops serving once the tenant goes back to Clean", async () => {
    const t = await world.createTenant();
    const editor = await world.addMember(t.id, "employee");
    await world.grantRoleTo(t.id, await world.createCustomRole(t.id, [["admin.manage_theme", "edit"]], "self"), editor.userId);
    const logo = await storeFile(t, editor, "logo");
    await publish(t, editor, { preset: "editorial", loginBrand: true, light: logo.id });
    expect((await fetchBrand(hostOf(t), path(logo))).status).toBe(200);
    expect((await getLoginBrand(hostOf(t)))?.presetId).toBe("editorial");

    const { rows } = await db.query<{ id: string }>("SELECT id::text FROM public.theme_versions WHERE tenant_id = $1 AND status = 'published'", [t.id]);
    await asSession(scope(t, editor), (tx) => tx.$queryRaw`SELECT public.theme_reset(${rows[0]!.id}::uuid)`);
    expect((await fetchBrand(hostOf(t), path(logo))).status).toBe(404);
    expect(await getLoginBrand(hostOf(t))).toBeNull();
  });
});
