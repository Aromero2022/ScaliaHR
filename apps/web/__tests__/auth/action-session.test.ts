import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { createChunks, createServerClient } from "@supabase/ssr";
import { ACTION_TOKEN_MIN_SECONDS, isServerActionRequest, keepSessionDuringAction, sessionToKeep } from "@/lib/supabase/action-session";
import { updateSession } from "@/lib/supabase/middleware";
import { supabaseServerTarget } from "@/lib/supabase/server-url";

/**
 * D67 (Phase 11 PR 5i), with the real @supabase/ssr and auth-js and Auth answered by a stub:
 * which session a Server Action keeps, the contract with auth-js the mechanism relies on, and
 * the middleware. The same guarantees against the local stack: __tests__/integration/action-session.test.ts.
 */

const SUPABASE_URL = "http://localhost:54321";
const KID = "d67-test-key";
const SUB = "5d1b7b9e-2f6a-4a51-9a39-0a3c7e3f6b10";

let keys: CryptoKeyPair;
let publicJwk: JsonWebKey;

const b64url = (data: string | Uint8Array) => Buffer.from(data).toString("base64url");

/** An ES256 token signed with this test's key, as Auth would issue it. */
async function token(exp: number, extra: Record<string, unknown> = {}): Promise<string> {
  const header = b64url(JSON.stringify({ alg: "ES256", kid: KID, typ: "JWT" }));
  const payload = b64url(
    JSON.stringify({ sub: SUB, role: "authenticated", aal: "aal1", tenant_id: "t1", app_role: "employee", iat: exp - 900, exp, ...extra }),
  );
  const signature = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, keys.privateKey, new TextEncoder().encode(`${header}.${payload}`));
  return `${header}.${payload}.${b64url(new Uint8Array(signature))}`;
}

const nowSeconds = () => Math.floor(Date.now() / 1000);

async function session(secondsLeft: number, refreshToken = "refresh-1") {
  const expiresAt = nowSeconds() + secondsLeft;
  return {
    access_token: await token(expiresAt),
    refresh_token: refreshToken,
    expires_at: expiresAt,
    expires_in: secondsLeft,
    token_type: "bearer",
    user: { id: SUB, aud: "authenticated", role: "authenticated", factors: [] },
  };
}

/** The value @supabase/ssr writes for a session, before it splits a long one into chunks. */
function cookieValue(stored: unknown): string {
  return `base64-${b64url(JSON.stringify(stored))}`;
}

// Auth and PostgREST, stubbed: the renewal (POST /token), the signing keys and the tenant lookup.
const renewals = vi.fn();
async function stubFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const url = new URL(input instanceof Request ? input.url : String(input));
  if (url.pathname === "/auth/v1/token") {
    renewals(url.searchParams.get("grant_type"), init?.method);
    return Response.json(await session(900, "refresh-2"));
  }
  if (url.pathname === "/auth/v1/.well-known/jwks.json") return Response.json({ keys: [{ ...publicJwk, kid: KID, alg: "ES256" }] });
  if (url.pathname === "/rest/v1/tenants") return Response.json([{ id: "t1", suspended_at: null }]);
  throw new Error(`unexpected request in the test: ${url.pathname}`);
}

beforeAll(async () => {
  keys = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"])) as CryptoKeyPair;
  publicJwk = await crypto.subtle.exportKey("jwk", keys.publicKey);
});

beforeEach(() => {
  renewals.mockClear();
  vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", SUPABASE_URL);
  vi.stubEnv("NEXT_PUBLIC_SUPABASE_ANON_KEY", "anon-key");
  vi.stubEnv("SUPABASE_INTERNAL_URL", "");
  vi.stubGlobal("fetch", vi.fn(stubFetch));
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("isServerActionRequest", () => {
  it("is true only with the Next-Action header the client router sends", () => {
    expect(isServerActionRequest(new Headers({ "next-action": "7f0e4c2a9b" }))).toBe(true);
    expect(isServerActionRequest(new Headers({ accept: "text/x-component" }))).toBe(false);
  });
});

describe("sessionToKeep: the stored session a Server Action uses as it is", () => {
  it(`keeps a session whose token has ${ACTION_TOKEN_MIN_SECONDS} s or more left, from a JSON string or an object`, async () => {
    const stored = await session(60);
    expect(sessionToKeep(JSON.stringify(stored), Date.now())?.access_token).toBe(stored.access_token);
    expect(sessionToKeep(stored, Date.now())?.access_token).toBe(stored.access_token);
    // expires_at is in whole seconds: one more keeps the boundary clear of the clock's fraction.
    expect(sessionToKeep(await session(ACTION_TOKEN_MIN_SECONDS + 1), Date.now())).not.toBeNull();
  });

  it(`leaves to auth-js a token with less than ${ACTION_TOKEN_MIN_SECONDS} s left, or expired`, async () => {
    expect(sessionToKeep(await session(ACTION_TOKEN_MIN_SECONDS - 1), Date.now())).toBeNull();
    expect(sessionToKeep(await session(-30), Date.now())).toBeNull();
  });

  it("goes by the earlier of the session's expires_at and the token's own exp", async () => {
    const stored = await session(60);
    // A later expires_at does not extend a token that expires in 5 s.
    expect(sessionToKeep({ ...stored, access_token: await token(nowSeconds() + 5), expires_at: nowSeconds() + 3600 }, Date.now())).toBeNull();
    // An expires_at about to pass sends it to auth-js even with a token valid for an hour.
    expect(sessionToKeep({ ...stored, access_token: await token(nowSeconds() + 3600), expires_at: nowSeconds() + 5 }, Date.now())).toBeNull();
  });

  it("leaves to auth-js whatever is not a usable session", async () => {
    const stored = await session(60);
    expect(sessionToKeep(null, Date.now())).toBeNull();
    expect(sessionToKeep("not json", Date.now())).toBeNull();
    expect(sessionToKeep({ ...stored, refresh_token: "" }, Date.now())).toBeNull();
    expect(sessionToKeep({ ...stored, access_token: "opaque-token" }, Date.now())).toBeNull();
    expect(sessionToKeep({ ...stored, access_token: "a.%%%.c" }, Date.now())).toBeNull();
  });
});

describe("the contract with auth-js that D67 relies on (auth-js 2.120)", () => {
  function serverClient(stored: unknown, encode: "user-and-tokens" | "tokens-only" = "user-and-tokens") {
    const target = supabaseServerTarget();
    // As @supabase/ssr stores it: one cookie, or name.0, name.1… once the value passes its chunk size.
    const jar = new Map(createChunks(target.cookieName, cookieValue(stored)).map(({ name, value }) => [name, value]));
    const writes: string[] = [];
    const client = createServerClient(target.url, "anon-key", {
      cookieOptions: { name: target.cookieName },
      cookies: {
        encode,
        getAll: () => [...jar].map(([name, value]) => ({ name, value })),
        setAll: (cookies) => cookies.forEach(({ name }) => writes.push(name)),
      },
    });
    return { client, writes, cookies: jar.size };
  }

  it("every session read goes through the private __loadSession", () => {
    const { client } = serverClient(null);
    expect(typeof (client.auth as unknown as { __loadSession: unknown }).__loadSession).toBe("function");
  });

  it("auth-js renews a token with 89 s left on its own (the 90 s margin) and writes the cookie", async () => {
    const { client, writes } = serverClient(await session(89));
    await client.auth.getSession();
    expect(renewals).toHaveBeenCalledWith("refresh_token", "POST");
    expect(writes).not.toEqual([]);
  });

  it("and leaves alone one with 91 s left", async () => {
    const { client, writes } = serverClient(await session(91));
    await client.auth.getSession();
    expect(renewals).not.toHaveBeenCalled();
    expect(writes).toEqual([]);
  });

  it("with keepSessionDuringAction, a token with 60 s left is read as it is: getSession, getClaims and the Data API renew nothing", async () => {
    const stored = await session(60);
    const { client, writes } = serverClient(stored);
    keepSessionDuringAction(client);
    expect((await client.auth.getSession()).data.session?.access_token).toBe(stored.access_token);
    expect((await client.auth.getClaims()).data?.claims.sub).toBe(SUB);
    expect((await client.from("tenants").select("id, suspended_at").eq("id", "t1").maybeSingle()).data).toEqual({ id: "t1", suspended_at: null });
    // Let the INITIAL_SESSION listeners finish: they read the session too.
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(renewals).not.toHaveBeenCalled();
    expect(writes).toEqual([]);
  });

  it("with keepSessionDuringAction, a session long enough for @supabase/ssr to split its cookie is read whole and renews nothing", async () => {
    const short = await session(60);
    const stored = { ...short, user: { ...short.user, user_metadata: { note: "x".repeat(6000) } } };
    const { client, writes, cookies } = serverClient(stored);
    expect(cookies).toBeGreaterThan(1);
    keepSessionDuringAction(client);
    expect((await client.auth.getSession()).data.session?.access_token).toBe(stored.access_token);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(renewals).not.toHaveBeenCalled();
    expect(writes).toEqual([]);
  });

  it("with cookies that keep only the tokens (userStorage), the pin stays off: auth-js renews as before, and the logs say so once", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const { client, writes } = serverClient(await session(60), "tokens-only");
    keepSessionDuringAction(client);
    keepSessionDuringAction(serverClient(await session(60), "tokens-only").client);
    await client.auth.getSession();
    expect(renewals).toHaveBeenCalledWith("refresh_token", "POST");
    expect(writes).not.toEqual([]);
    const lines = logged.mock.calls.map(([line]) => String(line)).filter((line) => line.includes("session.action_pin_unavailable"));
    // Two clients, one line: the first time in this process.
    expect(lines).toHaveLength(1);
  });
});

describe("middleware: a Server Action inside the renewal window (D67)", () => {
  async function visit(stored: unknown, action: boolean) {
    const target = supabaseServerTarget();
    const headers = new Headers({ host: "localhost:3000", cookie: `${target.cookieName}=${cookieValue(stored)}` });
    if (action) headers.set("next-action", "7f0e4c2a9b");
    return updateSession(new NextRequest("http://localhost:3000/employees", { method: action ? "POST" : "GET", headers }));
  }

  it("with Next-Action and a token still valid inside the window, writes no Set-Cookie and renews nothing", async () => {
    const res = await visit(await session(60), true);
    expect(res.status).toBe(200);
    expect(res.headers.get("location")).toBeNull();
    expect(res.headers.get("set-cookie")).toBeNull();
    expect(renewals).not.toHaveBeenCalled();
  });

  it("without Next-Action, the same session is renewed and its cookie written", async () => {
    const res = await visit(await session(60), false);
    expect(res.status).toBe(200);
    expect(renewals).toHaveBeenCalledWith("refresh_token", "POST");
    expect(res.headers.get("set-cookie")).toContain(supabaseServerTarget().cookieName);
  });

  it("an action with a forged token is sent to /login, not renewed", async () => {
    const stored = await session(60);
    const forged = { ...stored, access_token: (await token(stored.expires_at, { app_role: "owner" })).replace(/\.[^.]+$/, stored.access_token.slice(stored.access_token.lastIndexOf("."))) };
    const res = await visit(forged, true);
    expect(new URL(res.headers.get("location")!).pathname).toBe("/login");
    expect(renewals).not.toHaveBeenCalled();
  });

  // auth-js 2.120.1 answers such a token with an error instead of throwing. Either way the
  // visit must end at /login: a later auth-js that lets it through, or throws, fails here.
  it.each([
    ["a header that is not JSON", () => `${b64url("not json")}.${b64url(JSON.stringify({ sub: SUB, exp: nowSeconds() + 900 }))}.${b64url("signature")}`],
    ["a payload that is not JSON", () => `${b64url(JSON.stringify({ alg: "ES256", kid: KID, typ: "JWT" }))}.${b64url("not json")}.${b64url("signature")}`],
  ])("a token with %s is sent to /login, with or without Next-Action, and nothing is renewed", async (_name, malformed) => {
    // 900 s left in expires_at: auth-js has no reason to renew before it reads the token.
    const stored = { ...(await session(900)), access_token: malformed() };
    for (const action of [true, false]) {
      const res = await visit(stored, action);
      expect(new URL(res.headers.get("location")!).pathname).toBe("/login");
    }
    expect(renewals).not.toHaveBeenCalled();
  });
});
