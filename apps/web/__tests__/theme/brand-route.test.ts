import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * D18 (PR 7e-2a): the session's brand route, in its own order. The limiter's 429 comes before anything is read; the
 * session is read only for a well-formed path; the reader gets the tenant of the session's claims, never one the
 * request names; and an error reading the file is a 500 reported with the request id (safeError), stored by no
 * cache. The database and Storage cases are in integration/brand-route.test.ts.
 */

vi.mock("server-only", () => ({}));
const limitBrandRead = vi.fn(async (): Promise<Response | null> => null);
vi.mock("@/lib/rate-limit", () => ({ limitBrandRead: () => limitBrandRead() }));
const readPublishedBrandFile = vi.fn();
vi.mock("@/lib/storage/store", () => ({ readPublishedBrandFile: (...args: unknown[]) => readPublishedBrandFile(...args) }));
const getClaims = vi.fn();
vi.mock("@/lib/supabase/claims", () => ({ getClaims: () => getClaims() }));
const safeError = vi.fn(async () => "msg");
vi.mock("@/lib/errors/safe-error", () => ({ safeError: (...args: unknown[]) => safeError(...(args as [])) }));

const { GET } = await import("@/app/api/brand/[fileId]/[sha256]/route");

const TENANT = "5b2f6c1e-8d4a-4f3b-9c2e-1a7d6e5f4c3b";
const FILE = "0f6c3a52-1b7e-4c2d-9a4f-6d1e2b3c4d5e";
const HASH = "a".repeat(64);
const call = (fileId = FILE, path = `/api/brand/${FILE}/${HASH}`) =>
  GET(new Request(`http://localhost:3000${path}`, { headers: { "sec-fetch-site": "same-origin", "x-tenant-id": "someone-else" } }), {
    params: Promise.resolve({ fileId, sha256: HASH }),
  });

beforeEach(() => {
  limitBrandRead.mockReset().mockResolvedValue(null);
  readPublishedBrandFile.mockReset();
  getClaims.mockReset().mockResolvedValue({ userId: "u1", tenantId: TENANT, aal: "aal1", mfaStep: false, passwordChange: false });
  safeError.mockClear();
});

describe("GET /api/brand (D18, PR 7e-2a)", () => {
  it("answers the limiter's 429 before reading the session or the file", async () => {
    limitBrandRead.mockResolvedValueOnce(new Response(null, { status: 429, headers: { "Retry-After": "7" } }));
    const response = await call();
    expect(response.status).toBe(429);
    expect(response.headers.get("retry-after")).toBe("7");
    expect(getClaims).not.toHaveBeenCalled();
    expect(readPublishedBrandFile).not.toHaveBeenCalled();
  });

  it("reads neither the session nor the file for a path that is not a file id and a hash", async () => {
    const response = await call("not-a-uuid");
    expect(response.status).toBe(404);
    expect(getClaims).not.toHaveBeenCalled();
    expect(readPublishedBrandFile).not.toHaveBeenCalled();
  });

  it("reads the file of the session's tenant, whatever header the request carries", async () => {
    readPublishedBrandFile.mockResolvedValueOnce({ bytes: new Uint8Array([1, 2, 3]), contentType: "image/png" });
    const response = await call(FILE.toUpperCase());
    expect(response.status).toBe(200);
    expect(readPublishedBrandFile.mock.calls).toEqual([[TENANT, FILE, HASH, expect.any(AbortSignal)]]);
    expect(response.headers.get("content-length")).toBe("3");
  });

  it("is a 500 stored by no cache, reported with the request id, when the session or the file cannot be read", async () => {
    readPublishedBrandFile.mockRejectedValueOnce(new Error("S3 down"));
    const failed = await call();
    expect({ status: failed.status, cache: failed.headers.get("cache-control"), body: await failed.text() }).toEqual({
      status: 500,
      cache: "private, no-store",
      body: "",
    });
    expect(safeError.mock.calls).toEqual([["storage.session_brand_read", expect.any(Error)]]);
    getClaims.mockRejectedValueOnce(new Error("auth down"));
    expect((await call()).status).toBe(500);
    expect(safeError).toHaveBeenCalledTimes(2);
    // The limiter inside the try: what it throws is reported too, and nothing is read.
    limitBrandRead.mockRejectedValueOnce(new Error("limiter down"));
    expect((await call()).status).toBe(500);
    expect(safeError).toHaveBeenCalledTimes(3);
    expect(safeError).toHaveBeenLastCalledWith("storage.session_brand_read", new Error("limiter down"));
  });

  it("reports nothing when the browser left and the read stopped for it; any other error is reported (PR 7e-2a)", async () => {
    const left = () => {
      const controller = new AbortController();
      controller.abort();
      return GET(new Request(`http://localhost:3000/api/brand/${FILE}/${HASH}`, { headers: { "sec-fetch-site": "same-origin" }, signal: controller.signal }), {
        params: Promise.resolve({ fileId: FILE, sha256: HASH }),
      });
    };
    readPublishedBrandFile.mockRejectedValueOnce(new DOMException("The operation was aborted.", "AbortError"));
    expect((await left()).status).toBe(500);
    expect(safeError).not.toHaveBeenCalled();
    readPublishedBrandFile.mockRejectedValueOnce(new Error("stored file corrupt"));
    expect((await left()).status).toBe(500);
    expect(safeError.mock.calls).toEqual([["storage.session_brand_read", new Error("stored file corrupt")]]);
  });
});
