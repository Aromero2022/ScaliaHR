import { beforeEach, describe, expect, it, vi } from "vitest";

const queryRaw = vi.fn();
const headerValues = new Map<string, string>();
const getClaims = vi.fn();

vi.mock("@/lib/db/tenant-client", () => ({ prisma: { $queryRaw: (...args: unknown[]) => queryRaw(...args) } }));
vi.mock("next/headers", () => ({ headers: vi.fn(async () => ({ get: (name: string) => headerValues.get(name) ?? null })) }));
vi.mock("@/lib/supabase/claims", () => ({ getClaims: () => getClaims() }));

import {
  RATE_LIMITS,
  clientIp,
  consumeRateLimit,
  limitApi,
  limitFileRead,
  limitBrandRead,
  limitImport,
  limitThemeUpload,
  limitWrite,
  rateLimitKey,
  rateLimitMessage,
  tooManyRequests,
} from "@/lib/rate-limit";

/** The values bound into the SQL call, in order: key, action, max, window, tenant. */
function lastCallValues(): unknown[] {
  const [, ...values] = queryRaw.mock.calls.at(-1)!;
  return values;
}

beforeEach(() => {
  vi.clearAllMocks();
  headerValues.clear();
  vi.spyOn(console, "error").mockImplementation(() => {});
});

describe("consumeRateLimit (D28)", () => {
  it("allows when the database answers 0", async () => {
    queryRaw.mockResolvedValue([{ retry_after: 0 }]);
    await expect(consumeRateLimit("login", ["acme", "ana@acme.dev"])).resolves.toEqual({ allowed: true });
  });

  it("refuses with the seconds to wait", async () => {
    queryRaw.mockResolvedValue([{ retry_after: 42 }]);
    await expect(consumeRateLimit("login", ["acme", "ana@acme.dev"])).resolves.toEqual({
      allowed: false,
      retryAfter: 42,
      reason: "limited",
    });
  });

  it("sends a hashed key, the action's policy and the tenant", async () => {
    queryRaw.mockResolvedValue([{ retry_after: 0 }]);
    await consumeRateLimit("write", ["t1", "u1"], "t1");
    const [key, action, max, window, tenant] = lastCallValues();
    expect(key).toBe(rateLimitKey("write", ["t1", "u1"]));
    expect(key).toMatch(/^[\w-]{43}$/);
    expect([action, max, window, tenant]).toEqual(["write", RATE_LIMITS.write.maxTokens, RATE_LIMITS.write.windowSeconds, "t1"]);
  });

  it("never stores the email or IP in the key", async () => {
    const key = rateLimitKey("login", ["acme", "ana@acme.dev"]);
    expect(key).not.toContain("ana");
    expect(rateLimitKey("login", ["acme", "bob@acme.dev"])).not.toBe(key);
    expect(rateLimitKey("login_ip", ["acme", "ana@acme.dev"])).not.toBe(key);
  });

  it.each(["login_ip", "login", "mfa_verify", "tenant_create", "unsubscribe", "password_change"] as const)("%s fails closed when the limiter is down", async (action) => {
    queryRaw.mockRejectedValue(new Error("connection refused"));
    await expect(consumeRateLimit(action, ["x"])).resolves.toEqual({ allowed: false, retryAfter: 30, reason: "unavailable" });
  });

  it.each(["write", "api"] as const)("%s fails open when the limiter is down", async (action) => {
    queryRaw.mockRejectedValue(new Error("connection refused"));
    await expect(consumeRateLimit(action, ["x"])).resolves.toEqual({ allowed: true });
  });
});

describe("clientIp", () => {
  it("takes the last X-Forwarded-For hop, the one the proxy wrote", async () => {
    headerValues.set("x-forwarded-for", "6.6.6.6, 10.0.0.1, 203.0.113.7");
    await expect(clientIp()).resolves.toBe("203.0.113.7");
  });

  it("falls back to X-Real-IP, then to a fixed value", async () => {
    headerValues.set("x-real-ip", "198.51.100.2");
    await expect(clientIp()).resolves.toBe("198.51.100.2");
    headerValues.clear();
    await expect(clientIp()).resolves.toBe("unknown");
  });
});

describe("answers", () => {
  it("say how long to wait, in minutes when it is long", () => {
    expect(rateLimitMessage({ allowed: false, retryAfter: 42, reason: "limited" })).toBe(
      "Demasiados intentos. Intenta de nuevo en 42 segundos.",
    );
    expect(rateLimitMessage({ allowed: false, retryAfter: 3600, reason: "limited" })).toBe(
      "Demasiados intentos. Intenta de nuevo en 60 minutos.",
    );
    expect(rateLimitMessage({ allowed: false, retryAfter: 30, reason: "unavailable" })).toMatch(/^No se pudo procesar/);
  });

  it("HTTP routes get 429 with Retry-After", async () => {
    const response = tooManyRequests({ allowed: false, retryAfter: 17, reason: "limited" });
    expect(response.status).toBe(429);
    expect(response.headers.get("Retry-After")).toBe("17");
    await expect(response.json()).resolves.toEqual({ error: "too_many_requests" });
  });
});

describe("limitWrite / limitApi", () => {
  it("use the signed-in user's bucket with their tenant's limit", async () => {
    getClaims.mockResolvedValue({ userId: "u1", tenantId: "t1" });
    queryRaw.mockResolvedValue([{ retry_after: 0 }]);
    await expect(limitWrite()).resolves.toBeNull();
    const [key, action, , , tenant] = lastCallValues();
    expect([key, action, tenant]).toEqual([rateLimitKey("write", ["t1", "u1"]), "write", "t1"]);
  });

  it("use the client IP before a session", async () => {
    getClaims.mockResolvedValue(null);
    headerValues.set("x-forwarded-for", "203.0.113.7");
    queryRaw.mockResolvedValue([{ retry_after: 0 }]);
    await limitApi();
    const [key, action, , , tenant] = lastCallValues();
    expect([key, action, tenant]).toEqual([rateLimitKey("api", ["ip", "203.0.113.7"]), "api", null]);
  });

  it("return the message or the 429 when refused", async () => {
    getClaims.mockResolvedValue({ userId: "u1", tenantId: "t1" });
    queryRaw.mockResolvedValue([{ retry_after: 5 }]);
    await expect(limitWrite()).resolves.toBe("Demasiados intentos. Intenta de nuevo en 5 segundos.");
    const response = await limitApi();
    expect(response?.status).toBe(429);
  });
});

describe("limitImport (D65, PR 4c)", () => {
  it("spends the import bucket of the signed-in user, with the tenant's own limit, and fails closed", async () => {
    expect(RATE_LIMITS.import).toEqual({ maxTokens: 10, windowSeconds: 3600, failClosed: true });
    getClaims.mockResolvedValue({ userId: "u1", tenantId: "t1" });
    queryRaw.mockResolvedValue([{ retry_after: 0 }]);
    await expect(limitImport()).resolves.toBeNull();
    const [key, action, max, window, tenant] = lastCallValues();
    expect([key, action, max, window, tenant]).toEqual([rateLimitKey("import", ["t1", "u1"]), "import", 10, 3600, "t1"]);
  });

  it("answers with the wait when refused, and refuses when the limiter cannot answer", async () => {
    getClaims.mockResolvedValue({ userId: "u1", tenantId: "t1" });
    queryRaw.mockResolvedValue([{ retry_after: 600 }]);
    await expect(limitImport()).resolves.toBe("Demasiados intentos. Intenta de nuevo en 10 minutos.");
    queryRaw.mockRejectedValue(new Error("down"));
    await expect(limitImport()).resolves.toBe(rateLimitMessage({ allowed: false, retryAfter: 30, reason: "unavailable" }));
  });
});

describe("the theme's uploads and the file links (D18 and D75, PR 7e-1)", () => {
  it("spends the person's theme_upload bucket, 10 every 5 minutes, and refuses with 429 when the limiter cannot answer", async () => {
    expect(RATE_LIMITS.theme_upload).toEqual({ maxTokens: 10, windowSeconds: 300, failClosed: true });
    getClaims.mockResolvedValue({ userId: "u1", tenantId: "t1" });
    queryRaw.mockResolvedValue([{ retry_after: 0 }]);
    await expect(limitThemeUpload()).resolves.toBeNull();
    const [key, action, max, window] = lastCallValues();
    expect([key, action, max, window]).toEqual([rateLimitKey("theme_upload", ["t1", "u1"]), "theme_upload", 10, 300]);
    queryRaw.mockRejectedValue(new Error("down"));
    const refused = await limitThemeUpload();
    expect(refused?.status).toBe(429);
    expect(refused?.headers.get("retry-after")).toMatch(/^\d+$/);
  });

  it("gives /api/files its own file_read bucket, open when the limiter is down", async () => {
    expect(RATE_LIMITS.file_read).toEqual({ maxTokens: 120, windowSeconds: 60, failClosed: false });
    getClaims.mockResolvedValue({ userId: "u1", tenantId: "t1" });
    queryRaw.mockResolvedValue([{ retry_after: 0 }]);
    await expect(limitFileRead()).resolves.toBeNull();
    expect(lastCallValues()[1]).toBe("file_read");
    queryRaw.mockRejectedValue(new Error("down"));
    await expect(limitFileRead()).resolves.toBeNull();
    queryRaw.mockResolvedValue([{ retry_after: 7 }]);
    expect((await limitFileRead())?.status).toBe(429);
  });
});

describe("the bar's logos and the favicon (D18, PR 7e-2a)", () => {
  it("gives /api/brand its own brand_read bucket per person, 120 a minute, open when the limiter is down", async () => {
    expect(RATE_LIMITS.brand_read).toEqual({ maxTokens: 120, windowSeconds: 60, failClosed: false });
    getClaims.mockResolvedValue({ userId: "u1", tenantId: "t1" });
    queryRaw.mockResolvedValue([{ retry_after: 0 }]);
    await expect(limitBrandRead()).resolves.toBeNull();
    const [key, action, max, window] = lastCallValues();
    expect([key, action, max, window]).toEqual([rateLimitKey("brand_read", ["t1", "u1"]), "brand_read", 120, 60]);
    queryRaw.mockRejectedValue(new Error("down"));
    await expect(limitBrandRead()).resolves.toBeNull();
    queryRaw.mockResolvedValue([{ retry_after: 7 }]);
    const refused = await limitBrandRead();
    expect(refused?.status).toBe(429);
    expect(refused?.headers.get("retry-after")).toBe("7");
  });
});

describe("«Olvidé mi contraseña» (D68, PR 6d-2)", () => {
  it("spends per IP and per identifier on the request and per IP on the link, and all three fail closed", () => {
    expect(RATE_LIMITS.password_reset_ip).toEqual({ maxTokens: 10, windowSeconds: 900, failClosed: true });
    expect(RATE_LIMITS.password_reset).toEqual({ maxTokens: 3, windowSeconds: 900, failClosed: true });
    expect(RATE_LIMITS.password_reset_confirm).toEqual({ maxTokens: 10, windowSeconds: 300, failClosed: true });
  });

  it("gives the login's brand images their own per-IP bucket, closed when the limiter is down (D18, PR 7c)", () => {
    expect(RATE_LIMITS.login_brand).toEqual({ maxTokens: 120, windowSeconds: 60, failClosed: true });
  });
});
