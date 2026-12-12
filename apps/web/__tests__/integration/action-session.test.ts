import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import pg from "pg";
import { NextRequest } from "next/server";
import { createServerClient } from "@supabase/ssr";
import { updateSession } from "@/lib/supabase/middleware";
import { supabaseServerTarget } from "@/lib/supabase/server-url";
import { integrationEnv } from "./helpers/env";
import { TestWorld, claimsOf, type TestTenant } from "./helpers/world";

/**
 * D67 (Phase 11 PR 5i) against the local stack: real sessions from Auth, the real
 * middleware and the real server client, real RLS. A Server Action whose token is still
 * valid inside auth-js's 90 s renewal window renews nothing and writes no cookie; the
 * same request without Next-Action renews as before. The token is still verified.
 * The clock of this process is moved to just before the token's exp; Auth and PostgREST
 * keep the real one, for which the token is still valid.
 */

const env = integrationEnv();
process.env.NEXT_PUBLIC_SUPABASE_URL = env.supabaseUrl;
process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = env.anonKey;
process.env.APP_BASE_URL = "http://localhost:3000";
delete process.env.SUPABASE_INTERNAL_URL;

// The request the real server client (src/lib/supabase/server.ts) reads through next/headers.
const serverRequest = vi.hoisted(() => ({
  jar: new Map<string, string>(),
  writes: [] as string[],
  headers: new Headers(),
}));
vi.mock("next/headers", () => ({
  cookies: async () => ({
    getAll: () => [...serverRequest.jar].map(([name, value]) => ({ name, value })),
    set: (name: string, value: string) => {
      serverRequest.writes.push(name);
      serverRequest.jar.set(name, value);
    },
  }),
  headers: async () => serverRequest.headers,
}));
vi.mock("react", async () => {
  const actual = await vi.importActual<typeof import("react")>("react");
  // One client per call here: D35's per-request cache is React's, outside this test.
  return { ...actual, cache: (fn: (...a: unknown[]) => unknown) => fn };
});
const { createClient } = await import("@/lib/supabase/server");

const db = new pg.Client({ connectionString: env.dbUrl });
await db.connect();
const world = new TestWorld(env, db);
const target = supabaseServerTarget();

let tenant: TestTenant;

/** A fresh session (its own refresh token) as @supabase/ssr stores it, with the token's exp. */
async function storedSession(email: string): Promise<{ cookies: Map<string, string>; exp: number; accessToken: string }> {
  const session = await world.session(email);
  const exp = claimsOf(session.access_token).exp as number;
  const jar = new Map<string, string>();
  const client = createServerClient(target.url, env.anonKey, {
    cookieOptions: { name: target.cookieName },
    cookies: {
      getAll: () => [...jar].map(([name, value]) => ({ name, value })),
      setAll: (cookies) => cookies.forEach(({ name, value }) => jar.set(name, value)),
    },
  });
  const { error } = await client.auth.setSession(session);
  if (error) throw new Error(`setSession failed: ${error.message}`);
  return { cookies: jar, exp, accessToken: session.access_token };
}

/** The stored session rewritten (one cookie: a session this size fits in one chunk). */
function rewriteSession(jar: Map<string, string>, change: (session: Record<string, unknown>) => Record<string, unknown>): Map<string, string> {
  expect(jar.size).toBe(1);
  const [name, raw] = [...jar][0];
  const session = JSON.parse(Buffer.from(raw.slice("base64-".length), "base64url").toString("utf8")) as Record<string, unknown>;
  return new Map([[name, `base64-${Buffer.from(JSON.stringify(change(session)), "utf8").toString("base64url")}`]]);
}

/** This process's clock at `seconds` from the token's exp (negative: before it). */
function clockAt(exp: number, seconds: number): void {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime((exp + seconds) * 1000);
}

/** Calls to Auth's token endpoint (the renewal) from here on. */
function renewals(): () => number {
  const spy = vi.spyOn(globalThis, "fetch");
  return () => spy.mock.calls.filter(([input]) => String(input instanceof Request ? input.url : input).includes("/auth/v1/token")).length;
}

const cookieHeader = (jar: Map<string, string>) => [...jar].map(([name, value]) => `${name}=${value}`).join("; ");

async function visit(jar: Map<string, string>, path: string, action: boolean) {
  const headers = new Headers({ host: "localhost:3000", cookie: cookieHeader(jar) });
  if (action) headers.set("next-action", "7f0e4c2a9b");
  const res = await updateSession(new NextRequest(`http://localhost:3000${path}`, { method: action ? "POST" : "GET", headers }));
  return { status: res.status, location: res.headers.get("location"), setCookie: res.headers.get("set-cookie") };
}

beforeAll(async () => {
  tenant = await world.createTenant();
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  serverRequest.jar.clear();
  serverRequest.writes.length = 0;
  serverRequest.headers = new Headers();
});

afterAll(async () => {
  try {
    await world.cleanup();
  } finally {
    await db.end();
  }
});

describe("middleware: a Server Action inside the renewal window (D67)", () => {
  it("with Next-Action and a token still valid for 60 s, lets the action through with no renewal and no Set-Cookie", async () => {
    const { cookies, exp } = await storedSession(tenant.employee.email);
    clockAt(exp, -60);
    const count = renewals();
    const res = await visit(cookies, "/employees", true);
    expect(res.status).toBe(200);
    expect(res.location).toBeNull();
    expect(res.setCookie).toBeNull();
    expect(count()).toBe(0);
  });

  it("without Next-Action, the same request renews the session and writes its cookie", async () => {
    const { cookies, exp } = await storedSession(tenant.employee.email);
    clockAt(exp, -60);
    const count = renewals();
    const res = await visit(cookies, "/employees", false);
    expect(res.status).toBe(200);
    expect(count()).toBeGreaterThan(0);
    expect(res.setCookie).toContain(target.cookieName);
  });

  it("renews as before when the action's token has less than 10 s left", async () => {
    const { cookies, exp } = await storedSession(tenant.employee.email);
    clockAt(exp, -5);
    const count = renewals();
    const res = await visit(cookies, "/employees", true);
    expect(res.status).toBe(200);
    expect(count()).toBeGreaterThan(0);
    expect(res.setCookie).toContain(target.cookieName);
  });

  it("renews an expired session in an action as before (D67's residual case)", async () => {
    // Expired by the expires_at auth-js reads (the new token comes from Auth's real clock, so this
    // process's clock cannot be moved past the old one's exp).
    const { cookies } = await storedSession(tenant.employee.email);
    const expired = rewriteSession(cookies, (session) => ({ ...session, expires_at: Math.floor(Date.now() / 1000) - 30 }));
    const count = renewals();
    const res = await visit(expired, "/employees", true);
    expect(res.status).toBe(200);
    expect(count()).toBeGreaterThan(0);
    expect(res.setCookie).toContain(target.cookieName);
  });

  it("still verifies the token: a forged signature in an action is sent to /login, and nothing is renewed", async () => {
    const { cookies, exp, accessToken } = await storedSession(tenant.employee.email);
    // The signature's last characters changed; header and payload (its exp) kept.
    const forgedToken = accessToken.slice(0, -2) + (accessToken.endsWith("AA") ? "BB" : "AA");
    const forged = rewriteSession(cookies, (session) => ({ ...session, access_token: forgedToken }));
    clockAt(exp, -60);
    const count = renewals();
    const res = await visit(forged, "/employees", true);
    expect(res.status).toBe(307);
    expect(new URL(res.location!).pathname).toBe("/login");
    expect(count()).toBe(0);
  });

  it("/api/session without a session goes to /login: SessionKeeper reads the redirect as a session gone", async () => {
    const count = renewals();
    const res = await visit(new Map(), "/api/session", false);
    expect(res.status).toBe(307);
    expect(new URL(res.location!).pathname).toBe("/login");
    expect(count()).toBe(0);
  });

  it("keeps a session renewed on the way to the MFA step (an administrator at aal1): the redirect carries its cookie", async () => {
    const { cookies, exp } = await storedSession(tenant.admin.email);
    clockAt(exp, -60);
    const count = renewals();
    const res = await visit(cookies, "/dashboard", false);
    expect(res.status).toBe(307);
    expect(new URL(res.location!).pathname).toMatch(/^\/mfa\//);
    expect(count()).toBeGreaterThan(0);
    expect(res.setCookie).toContain(target.cookieName);
  });
});

describe("server client: a Server Action inside the renewal window (D67)", () => {
  async function actionClient(email: string, action: boolean) {
    const { cookies, exp } = await storedSession(email);
    cookies.forEach((value, name) => serverRequest.jar.set(name, value));
    if (action) serverRequest.headers.set("next-action", "7f0e4c2a9b");
    clockAt(exp, -60);
    return { count: renewals(), client: await createClient() };
  }

  it("reads under RLS with the stored token and writes no cookie", async () => {
    const { count, client } = await actionClient(tenant.employee.email, true);
    const { data: claims } = await client.auth.getClaims();
    expect(claims?.claims.sub).toBe(tenant.employee.authId);
    const { data: user } = await client.auth.getUser();
    expect(user.user?.id).toBe(tenant.employee.authId);
    const { data, error } = await client.from("users").select("id").eq("id", tenant.employee.userId);
    expect(error).toBeNull();
    expect(data).toEqual([{ id: tenant.employee.userId }]);
    expect(count()).toBe(0);
    expect(serverRequest.writes).toEqual([]);
  });

  it("without Next-Action, the same read renews the session and writes its cookie", async () => {
    const { count, client } = await actionClient(tenant.employee.email, false);
    const { error } = await client.from("users").select("id").eq("id", tenant.employee.userId);
    expect(error).toBeNull();
    expect(count()).toBeGreaterThan(0);
    expect(serverRequest.writes).toContain(target.cookieName);
  });

  it("a session ended in Auth (signed out) is still refused by getUser() in an action, as before D67", async () => {
    const { cookies } = await storedSession(tenant.employee.email);
    const signOut = createServerClient(target.url, env.anonKey, {
      cookieOptions: { name: target.cookieName },
      cookies: { getAll: () => [...cookies].map(([name, value]) => ({ name, value })), setAll: () => undefined },
    });
    expect((await signOut.auth.signOut({ scope: "local" })).error).toBeNull();
    cookies.forEach((value, name) => serverRequest.jar.set(name, value));
    serverRequest.headers.set("next-action", "7f0e4c2a9b");
    const count = renewals();
    const client = await createClient();
    // D34: getClaims() checks the token alone, so it passes until exp; getUser() asks Auth, which refuses it.
    const { data, error } = await client.auth.getUser();
    expect(data.user).toBeNull();
    expect(error).not.toBeNull();
    expect(count()).toBe(0);
  });

  it("an explicit refreshSession() in an action (the tenant switch) still renews, writes, and is what the next read sees", async () => {
    const { count, client } = await actionClient(tenant.employee.email, true);
    const { data: refreshed, error } = await client.auth.refreshSession();
    expect(error).toBeNull();
    expect(count()).toBe(1);
    expect(serverRequest.writes).toContain(target.cookieName);
    const { data } = await client.auth.getSession();
    expect(data.session?.access_token).toBe(refreshed.session?.access_token);
  });
});
