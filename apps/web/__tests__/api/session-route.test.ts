import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/** D67 (Phase 11 PR 5i): /api/session, what SessionKeeper asks before the token expires. */

const limitApi = vi.fn(async () => null as Response | null);
vi.mock("@/lib/rate-limit", () => ({ limitApi: () => limitApi() }));
const getClaims = vi.fn();
vi.mock("@/lib/supabase/claims", async () => {
  const actual = await vi.importActual<typeof import("@/lib/supabase/claims")>("@/lib/supabase/claims");
  return { tokenSecondsLeft: actual.tokenSecondsLeft, getClaims: () => getClaims() };
});
vi.mock("server-only", () => ({}));

import { GET } from "@/app/api/session/route";

const NOW = Date.UTC(2026, 11, 11, 22, 0, 0);
const claims = (expiresAt: number) => ({ userId: "u1", email: "a@b.c", tenantId: "t1", appRole: "employee", aal: "aal1", expiresAt });

beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
});

afterEach(() => {
  vi.useRealTimers();
});

describe("GET /api/session (D67)", () => {
  it("answers only the seconds the current token has left, by the server's clock, never cached", async () => {
    getClaims.mockResolvedValue(claims(NOW / 1000 + 840));
    const res = await GET();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ expiresIn: 840 });
    expect(res.headers.get("cache-control")).toBe("private, no-store");
  });

  it("answers 0, not a negative number, for a token already expired", async () => {
    getClaims.mockResolvedValue(claims(NOW / 1000 - 30));
    expect(await (await GET()).json()).toEqual({ expiresIn: 0 });
  });

  it("answers 401 without a session", async () => {
    getClaims.mockResolvedValue(null);
    const res = await GET();
    expect(res.status).toBe(401);
    expect(res.headers.get("cache-control")).toBe("private, no-store");
  });

  it("puts the limiter first: a 429 answers before the session is read", async () => {
    limitApi.mockResolvedValueOnce(new Response(null, { status: 429 }));
    const res = await GET();
    expect(res.status).toBe(429);
    expect(getClaims).not.toHaveBeenCalled();
  });
});
