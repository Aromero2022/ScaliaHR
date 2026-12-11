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
import { expiresInFrom, renewSessionWith } from "@/lib/auth/session-keeper";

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
    const body: unknown = await res.json();
    expect(body).toEqual({ expiresIn: 840 });
    expect(res.headers.get("cache-control")).toBe("private, no-store");
    // The contract both sides share: what the route answers is what SessionKeeper reads.
    expect(expiresInFrom(body)).toBe(840);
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

describe("renewSessionWith: how SessionKeeper reads the answer (D67)", () => {
  const answer = (init: { type?: ResponseType; status: number; body?: unknown; json?: () => Promise<unknown> }) => {
    const fetchSession = vi.fn(async () => ({
      type: init.type ?? "basic",
      status: init.status,
      ok: init.status >= 200 && init.status < 300,
      json: init.json ?? (async () => init.body),
    }));
    return { fetchSession, result: () => renewSessionWith(fetchSession) };
  };

  it("asks /api/session with no cache, the page's cookies and no redirect followed", async () => {
    const { fetchSession, result } = answer({ status: 200, body: { expiresIn: 900 } });
    expect(await result()).toEqual({ kind: "renewed", expiresIn: 900 });
    expect(fetchSession).toHaveBeenCalledWith("/api/session", { cache: "no-store", credentials: "same-origin", redirect: "manual" });
  });

  it("the middleware's redirect (to /login or an MFA step) or a 401 means the session is gone", async () => {
    expect(await answer({ type: "opaqueredirect", status: 0 }).result()).toEqual({ kind: "gone" });
    expect(await answer({ status: 401, body: { error: "unauthorized" } }).result()).toEqual({ kind: "gone" });
  });

  it("a 429 or a 5xx is a failed request, not a gone session", async () => {
    expect(await answer({ status: 429 }).result()).toEqual({ kind: "failed" });
    expect(await answer({ status: 503 }).result()).toEqual({ kind: "failed" });
  });

  it("a body that is not the contract is a failed request", async () => {
    for (const body of [{}, null, { expiresIn: -1 }, { expiresIn: 1.5 }, { expiresIn: "900" }]) {
      expect(await answer({ status: 200, body }).result()).toEqual({ kind: "failed" });
    }
    const notJson = answer({ status: 200, json: () => Promise.reject(new SyntaxError("Unexpected token <")) });
    expect(await notJson.result()).toEqual({ kind: "failed" });
  });

  it("no answer (offline) is a failed request", async () => {
    expect(await renewSessionWith(() => Promise.reject(new TypeError("Failed to fetch")))).toEqual({ kind: "failed" });
  });
});
