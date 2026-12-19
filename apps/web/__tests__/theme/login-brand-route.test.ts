import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * D18 (PR 7c): the brand route's own order, and the login pages' reads. The route answers the limiter's 429 before
 * reading anything, and an error reading the file is a 500 reported with the request id (safeError), stored by no
 * cache. The pages read the brand only on a tenant's subdomain: on the app host never, whatever company code the
 * person typed or kept (the user's answer 13). The database and Storage cases are in integration/login-brand.test.ts.
 */

vi.mock("server-only", () => ({}));
const limitLoginBrand = vi.fn(async (): Promise<Response | null> => null);
vi.mock("@/lib/rate-limit", () => ({ limitLoginBrand: () => limitLoginBrand() }));
const readLoginBrandFile = vi.fn();
vi.mock("@/lib/storage/store", () => ({ readLoginBrandFile: (...args: unknown[]) => readLoginBrandFile(...args) }));
const safeError = vi.fn(async () => "msg");
vi.mock("@/lib/errors/safe-error", () => ({ safeError: (...args: unknown[]) => safeError(...(args as [])) }));
const getLoginBrand = vi.fn(async (_host: string | null): Promise<unknown> => null);
vi.mock("@/lib/theme/login-brand", () => ({ getLoginBrand: (host: string | null) => getLoginBrand(host) }));
const requestHeaders = { value: new Headers() };
vi.mock("next/headers", () => ({
  headers: async () => requestHeaders.value,
  cookies: async () => ({ get: () => ({ value: "acme-corp" }) }),
}));
vi.mock("@/lib/auth/demo-hint", () => ({ demoLoginHint: () => null }));

const { GET } = await import("@/app/login/brand/[fileId]/[sha256]/route");
const { default: LoginPage } = await import("@/app/login/page");
const { default: ForgotPasswordPage } = await import("@/app/login/forgot/page");

const FILE = "0f6c3a52-1b7e-4c2d-9a4f-6d1e2b3c4d5e";
const HASH = "a".repeat(64);
const call = (host = "acme-corp.localhost:3000") =>
  GET(new Request(`http://${host}/login/brand/${FILE}/${HASH}`, { headers: { host, "sec-fetch-site": "same-origin" } }), {
    params: Promise.resolve({ fileId: FILE, sha256: HASH }),
  });

beforeEach(() => {
  limitLoginBrand.mockReset().mockResolvedValue(null);
  readLoginBrandFile.mockReset();
  safeError.mockClear();
  getLoginBrand.mockClear();
});

describe("GET /login/brand (D18, PR 7c)", () => {
  it("answers the limiter's 429 before reading anything", async () => {
    limitLoginBrand.mockResolvedValueOnce(new Response(null, { status: 429, headers: { "Retry-After": "30" } }));
    const response = await call();
    expect(response.status).toBe(429);
    expect(readLoginBrandFile).not.toHaveBeenCalled();
  });

  it("reads the file of the host's slug with the id and hash of the path", async () => {
    readLoginBrandFile.mockResolvedValueOnce({ bytes: new Uint8Array([1, 2, 3]), contentType: "image/webp" });
    const response = await call();
    expect(response.status).toBe(200);
    expect(readLoginBrandFile).toHaveBeenCalledWith("acme-corp", FILE, HASH, expect.any(AbortSignal));
    expect(response.headers.get("content-type")).toBe("image/webp");
  });

  it("is a 500 stored by no cache, reported with the request id, when the file cannot be read", async () => {
    readLoginBrandFile.mockRejectedValueOnce(new Error("S3 down"));
    const response = await call();
    expect(response.status).toBe(500);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(safeError).toHaveBeenCalledWith("storage.brand_read", expect.any(Error));
  });
});

describe("the login pages read the brand on a subdomain only (D18, PR 7c)", () => {
  it("never read it on the app host, even with a company code kept in the cookie", async () => {
    requestHeaders.value = new Headers({ host: "localhost:3000" });
    for (const page of [LoginPage, ForgotPasswordPage]) {
      const element = (await page()) as { props: { brand: unknown; showCompanyCode: boolean } };
      expect(element.props).toMatchObject({ brand: null, showCompanyCode: true });
    }
    expect(getLoginBrand).not.toHaveBeenCalled();
  });

  it("hand the subdomain's brand to the form", async () => {
    const brand = { tenantName: "Acme Corp", presetId: "soft", logoLight: null, logoDark: null, background: null };
    getLoginBrand.mockResolvedValue(brand);
    requestHeaders.value = new Headers({ host: "acme-corp.localhost:3000" });
    for (const page of [LoginPage, ForgotPasswordPage]) {
      const element = (await page()) as { props: { brand: unknown; showCompanyCode: boolean } };
      expect(element.props).toMatchObject({ brand, showCompanyCode: false });
    }
    expect(getLoginBrand.mock.calls).toEqual([["acme-corp.localhost:3000"], ["acme-corp.localhost:3000"]]);
  });
});
