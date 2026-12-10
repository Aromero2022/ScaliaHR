import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import pg from "pg";
import { generateSync } from "otplib";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { integrationEnv } from "./helpers/env";
import { TestWorld } from "./helpers/world";
import { publishedDefinition } from "./helpers/workflows";

/**
 * Phase 10, PR 7: `npm run demo:pasada` readies the local stack for the
 * manual pass with screen readers, and `npm run demo:pasada:limpiar` undoes
 * it (docs/RUNBOOK.md §12). Against the local database:
 * - the script refuses any other database before touching anything, and
 *   refuses, without removing anything, while e2e accounts or another
 *   account hold its people;
 * - it creates four accounts that sign in with the passwords it printed (the
 *   admin reaches AAL2 with her printed TOTP secret), writes no file, and
 *   leaves pending requests made by the D59 engine: two types for Laura and
 *   for Pedro, one with a comment and a send-back in its log;
 * - run again, it starts over with new passwords;
 * - the cleanup leaves nothing of it and nothing else changed, the same codes
 *   in another tenant and other workflows of the demo tenant included.
 * Running this file removes a pasada the local stack had (RUNBOOK §12.5).
 */

const env = integrationEnv();
const SCRIPT = path.resolve(__dirname, "../../../../scripts/demo-pasada.mjs");
const TENANT = "a0000000-0000-0000-0000-000000000001";
const CODES = ["pasada-datos-laura", "pasada-datos-pedro", "pasada-puesto-laura", "pasada-puesto-pedro"];
const person = (n: number) => `e0000000-0000-0000-0000-${String(n).padStart(12, "0")}`;
const PEOPLE = {
  "empleada@pasada.scaliahr.test": { userId: person(11), appRole: "employee" },
  "admin@pasada.scaliahr.test": { userId: person(4), appRole: "hr_admin" },
  "aprobadora@pasada.scaliahr.test": { userId: person(6), appRole: "employee" },
  "jefe@pasada.scaliahr.test": { userId: person(5), appRole: "employee" },
} as const;
type Email = keyof typeof PEOPLE;
const EMAILS = Object.keys(PEOPLE).sort();
const LAURA = person(6);
const PEDRO = person(5);
const GABRIELA = person(11);

const db = new pg.Client({ connectionString: env.dbUrl });
const app = new pg.Client({ connectionString: env.prismaAppDbUrl });
const world = new TestWorld(env, db);

beforeAll(async () => {
  await Promise.all([db.connect(), app.connect()]);
});

afterAll(async () => {
  try {
    // Whatever a failed assertion left behind; a failed cleanup fails the file, after the world's own cleanup.
    const cleaned = await script(["limpiar", env.dbUrl]);
    await world.cleanup();
    if (cleaned.code !== 0) throw new Error(`demo:pasada:limpiar failed: ${cleaned.stderr}`);
  } finally {
    await Promise.allSettled([db.end(), app.end()]);
  }
});

/**
 * Runs the script and never throws: execFile's own error would carry the
 * command line (the prisma_app URL and the service key) and the printed
 * passwords into the test log.
 */
function script(args: string[], cwd?: string): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile("node", [SCRIPT, ...args], { cwd, timeout: 120_000 }, (error, stdout, stderr) => {
      // A spawn failure or a timeout has no exit code: say which, without the command line.
      const code = error ? (typeof error.code === "number" ? error.code : -1) : 0;
      const why = error && code === -1 ? `\n(not run to the end: ${error.killed ? `killed by ${error.signal}` : String(error.code)})` : "";
      resolve({ code, stdout: String(stdout), stderr: String(stderr) + why });
    });
  });
}

/** Runs `limpiar` and requires it to succeed. */
async function limpiar(): Promise<{ stdout: string }> {
  const result = await script(["limpiar", env.dbUrl]);
  if (result.code !== 0) throw new Error(`demo:pasada:limpiar exited ${result.code}: ${result.stderr}`);
  return result;
}

const crearArgs = () => ["crear", env.dbUrl, env.prismaAppDbUrl, env.supabaseUrl, env.serviceKey, env.anonKey];

async function crear(cwd?: string): Promise<{ stdout: string; stderr: string }> {
  const result = await script(crearArgs(), cwd);
  if (result.code !== 0) throw new Error(`demo:pasada exited ${result.code}: ${result.stderr}`);
  return result;
}

/** The accounts and secrets the script printed, read the way a person would. */
function printed(stdout: string): { passwords: Record<Email, string>; totpSecret: string; totpUri: string } {
  const passwords = Object.fromEntries(
    [...stdout.matchAll(/correo:\s+(\S+)\n\s+contraseña:\s+(\S+)/g)].map((m) => [m[1], m[2]]),
  ) as Record<Email, string>;
  return {
    passwords,
    totpSecret: /secreto TOTP:\s+(\S+)/.exec(stdout)?.[1] ?? "",
    totpUri: /enlace TOTP:\s+(\S+)/.exec(stdout)?.[1] ?? "",
  };
}

async function authCall(route: string, body: unknown, token?: string): Promise<{ status: number; json: Record<string, unknown> }> {
  const res = await fetch(`${env.supabaseUrl}/auth/v1${route}`, {
    method: "POST",
    headers: { apikey: env.anonKey, Authorization: `Bearer ${token ?? env.anonKey}`, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: res.status, json: (await res.json().catch(() => ({}))) as Record<string, unknown> };
}

const signIn = (email: string, password: string) => authCall("/token?grant_type=password", { email, password });
const aal = (token: string) => JSON.parse(Buffer.from(token.split(".")[1] ?? "", "base64url").toString("utf-8")).aal as string;

async function accountIds(): Promise<string[]> {
  const { rows } = await db.query<{ id: string }>("SELECT id::text AS id FROM auth.users WHERE email LIKE '%@pasada.scaliahr.test'");
  return rows.map((r) => r.id);
}

/** A user the Auth admin API creates outside the pasada and the e2e; removed by the caller. */
async function otherAuthUser(email: string): Promise<string> {
  const res = await fetch(`${env.supabaseUrl}/auth/v1/admin/users`, {
    method: "POST",
    headers: { apikey: env.serviceKey, Authorization: `Bearer ${env.serviceKey}`, "Content-Type": "application/json" },
    body: JSON.stringify({ email, password: `Otra-${randomUUID()}`, email_confirm: true }),
  });
  expect(res.status).toBe(200);
  return ((await res.json()) as { id: string }).id;
}

/** approver → object type → requests waiting on them, read straight from the tables. */
async function pendingByApprover(): Promise<Record<string, Record<string, number>>> {
  const { rows } = await db.query<{ approver: string; object_type: string; n: number }>(
    `SELECT a.user_id::text AS approver, r.object_type, count(*)::int AS n
     FROM public.workflow_request_assignees a
     JOIN public.workflow_requests r ON r.id = a.request_id
     JOIN public.workflow_definitions d ON d.id = r.definition_id
     WHERE a.tenant_id = $1 AND d.code = ANY($2::text[]) AND r.status = 'pending' AND a.released_at IS NULL
     GROUP BY 1, 2`,
    [TENANT, CODES],
  );
  const out: Record<string, Record<string, number>> = {};
  for (const r of rows) out[r.approver] = { ...out[r.approver], [r.object_type]: r.n };
  return out;
}

/** Everything that is not the pasada's: it must be the same before `crear` and after `limpiar`. */
async function everythingElse(): Promise<Record<string, number>> {
  const pasadaDefinitions = "SELECT id FROM public.workflow_definitions WHERE tenant_id = $1 AND code = ANY($2::text[])";
  const pasadaRequests = `SELECT id FROM public.workflow_requests WHERE definition_id IN (${pasadaDefinitions})`;
  const { rows: [counts] } = await db.query<Record<string, number>>(
    `SELECT (SELECT count(*) FROM auth.users WHERE email NOT LIKE '%@pasada.scaliahr.test')::int AS auth_users,
            (SELECT count(*) FROM public.user_tenant_memberships m JOIN auth.users u ON u.id = m.user_id
               WHERE u.email NOT LIKE '%@pasada.scaliahr.test')::int AS memberships,
            (SELECT count(*) FROM public.users WHERE auth_uid IS NOT NULL)::int AS linked_people,
            (SELECT count(*) FROM public.users)::int AS people,
            (SELECT count(*) FROM public.workflow_definitions WHERE id NOT IN (${pasadaDefinitions}))::int AS definitions,
            (SELECT count(*) FROM public.workflow_steps WHERE definition_id NOT IN (${pasadaDefinitions}))::int AS steps,
            (SELECT count(*) FROM public.workflow_requests WHERE id NOT IN (${pasadaRequests}))::int AS requests,
            (SELECT count(*) FROM public.workflow_actions WHERE request_id NOT IN (${pasadaRequests}))::int AS actions,
            (SELECT count(*) FROM public.workflow_request_assignees WHERE request_id NOT IN (${pasadaRequests}))::int AS assignments,
            (SELECT count(*) FROM public.notification_outbox
               WHERE workflow_request_id IS NULL OR workflow_request_id NOT IN (${pasadaRequests}))::int AS notices`,
    [TENANT, CODES],
  );
  return counts;
}

describe("demo:pasada (Phase 10, PR 7; RUNBOOK §12)", () => {
  it("refuses a non-local database or Supabase, or an engine connection that is not prisma_app, before touching anything", async () => {
    const before = await accountIds();
    const refused = async (args: string[], message: string) => {
      const result = await script(args);
      expect(result.code).toBe(1);
      expect(result.stderr).toContain(message);
    };
    // A documentation address: without the guard, the script would hang trying to reach it.
    await refused(["crear", "postgresql://postgres:x@203.0.113.10:5432/postgres", env.prismaAppDbUrl, env.supabaseUrl, "k", "k"], "non-local database");
    await refused(["crear", env.dbUrl, "postgresql://prisma_app:x@203.0.113.10:5432/postgres", env.supabaseUrl, "k", "k"], "non-local database");
    await refused(["crear", env.dbUrl, env.prismaAppDbUrl, "https://abc.supabase.co", "k", "k"], "non-local Supabase");
    await refused(["crear", env.dbUrl, env.dbUrl, env.supabaseUrl, "k", "k"], "must be prisma_app");
    await refused(["limpiar", "postgresql://postgres:x@203.0.113.10:5432/postgres"], "non-local database");
    await refused(["limpiar", "postgresql://postgres:x@127.0.0.1:54322/postgres?host=203.0.113.10"], "query parameters");
    expect(await accountIds()).toEqual(before);
  });

  it("refuses, creating nothing, while e2e accounts or another account hold its people", async () => {
    await limpiar();
    const e2e = await otherAuthUser(`pasada-${randomUUID().slice(0, 8)}@e2e.scaliahr.test`);
    try {
      const result = await script(crearArgs());
      expect(result.code).toBe(1);
      expect(result.stderr).toContain("there are e2e accounts");
      expect(await accountIds()).toEqual([]);
    } finally {
      await db.query("DELETE FROM auth.users WHERE id = $1", [e2e]);
    }
    const other = await otherAuthUser(`otra-${randomUUID().slice(0, 8)}@example.test`);
    try {
      const linked = await db.query("UPDATE public.users SET auth_uid = $1 WHERE id = $2 AND auth_uid IS NULL", [other, GABRIELA]);
      expect(linked.rowCount).toBe(1);
      const result = await script(crearArgs());
      expect(result.code).toBe(1);
      expect(result.stderr).toContain(`already have another account: ${GABRIELA}`);
      expect(await accountIds()).toEqual([]);
    } finally {
      await db.query("UPDATE public.users SET auth_uid = NULL WHERE id = $1 AND auth_uid = $2", [GABRIELA, other]);
      await db.query("DELETE FROM auth.users WHERE id = $1", [other]);
    }
  });

  it("creates the accounts and the pending requests through the engine, starts over when run again, and the cleanup leaves nothing else changed", async () => {
    // What the cleanup must not touch: the pasada's codes in another tenant, and another pasada-like code in the demo tenant.
    const b = await world.createTenant();
    const foreign = await publishedDefinition(db, { tenantId: b.id, code: "pasada-puesto-laura", objectType: "ec_job_information", steps: [{ type: "person", user: b.manager.userId }] });
    const sibling = await publishedDefinition(db, { tenantId: TENANT, code: "pasada-otro", objectType: "pasada_otro", steps: [{ type: "person", user: LAURA }] });
    // A request of the other tenant's same-code workflow, through the engine: its log, assignment and notice must survive too.
    await app.query("BEGIN");
    let foreignRequest: string;
    try {
      await app.query("SELECT set_config('request.jwt.claims', $1, true)", [JSON.stringify({ sub: b.employee.authId, tenant_id: b.id, role: "authenticated" })]);
      const { rows: [started] } = await app.query<{ id: string }>("SELECT public.workflow_start('pasada-puesto-laura', gen_random_uuid(), $1, NULL)::text AS id", [b.admin.userId]);
      foreignRequest = started.id;
      await app.query("COMMIT");
    } catch (error) {
      await app.query("ROLLBACK");
      throw error;
    }
    try {
      await limpiar();
      const before = await everythingElse();
      const repoBefore = await gitStatus();

      // Two runs, from an empty folder: nothing is written to a file, and the passwords only reach stdout.
      const cwd = mkdtempSync(path.join(tmpdir(), "pasada-"));
      let first: ReturnType<typeof printed>;
      let second: ReturnType<typeof printed>;
      try {
        const run1 = await crear(cwd);
        first = printed(run1.stdout);
        const run2 = await crear(cwd);
        second = printed(run2.stdout);
        expect(readdirSync(cwd)).toEqual([]);
        for (const [run, out] of [[run1, first], [run2, second]] as const) {
          expect(Object.values(out.passwords).some((p) => run.stderr.includes(p))).toBe(false);
        }
      } finally {
        rmSync(cwd, { recursive: true, force: true });
      }
      expect(await gitStatus()).toBe(repoBefore);

      // Four accounts, each linked to its person with its role; only the admin has a factor; the second run made new passwords.
      expect(Object.keys(first.passwords).sort()).toEqual(EMAILS);
      expect(Object.keys(second.passwords).sort()).toEqual(EMAILS);
      const ids = await accountIds();
      expect(ids).toHaveLength(4);
      const { rows: links } = await db.query<{ email: string; user_id: string; app_role: string; factors: number }>(
        `SELECT u.email, p.id::text AS user_id, m.app_role::text AS app_role,
                (SELECT count(*) FROM auth.mfa_factors f WHERE f.user_id = u.id AND f.status = 'verified')::int AS factors
         FROM auth.users u JOIN public.users p ON p.auth_uid = u.id
         JOIN public.user_tenant_memberships m ON m.user_id = u.id AND m.tenant_id = $1
         WHERE u.email LIKE '%@pasada.scaliahr.test'`,
        [TENANT],
      );
      expect(Object.fromEntries(links.map((l) => [l.email, { userId: l.user_id, appRole: l.app_role }]))).toEqual(PEOPLE);
      expect(Object.fromEntries(links.map((l) => [l.email, l.factors]))).toEqual({
        "empleada@pasada.scaliahr.test": 0,
        "admin@pasada.scaliahr.test": 1,
        "aprobadora@pasada.scaliahr.test": 0,
        "jefe@pasada.scaliahr.test": 0,
      });
      for (const email of EMAILS as Email[]) {
        // Booleans, not the values: a failure must not print a password.
        expect(second.passwords[email].length >= 20, email).toBe(true);
        expect(second.passwords[email] !== first.passwords[email], email).toBe(true);
      }
      const old = await signIn("empleada@pasada.scaliahr.test", first.passwords["empleada@pasada.scaliahr.test"]);
      expect(old.status).toBe(400);
      expect(old.json.error_code).toBe("invalid_credentials");

      // Each printed password signs in; the admin reaches AAL2 with the printed TOTP secret.
      for (const email of EMAILS as Email[]) {
        const session = await signIn(email, second.passwords[email]);
        expect(session.status, email).toBe(200);
        if (email !== "admin@pasada.scaliahr.test") continue;
        const token = session.json.access_token as string;
        expect(aal(token)).toBe("aal1");
        expect(/^otpauth:\/\/totp\//.test(second.totpUri)).toBe(true);
        expect(second.totpUri.includes(`secret=${second.totpSecret}`)).toBe(true);
        const { rows: [factor] } = await db.query<{ id: string }>(
          "SELECT f.id::text AS id FROM auth.mfa_factors f JOIN auth.users u ON u.id = f.user_id WHERE u.email = $1 AND f.status = 'verified'",
          [email],
        );
        const challenge = await authCall(`/factors/${factor.id}/challenge`, {}, token);
        const verified = await authCall(`/factors/${factor.id}/verify`, { challenge_id: challenge.json.id, code: generateSync({ secret: second.totpSecret }) }, token);
        expect(verified.status).toBe(200);
        expect(aal(verified.json.access_token as string)).toBe("aal2");
      }

      // Two types for Laura and for Pedro, three or more of one and one of the other; nothing doubled by the second run.
      const pending = await pendingByApprover();
      expect(pending).toEqual({
        [LAURA]: { ec_job_information: 4, ec_personal_information: 1 },
        [PEDRO]: { ec_job_information: 3, ec_personal_information: 1 },
      });
      for (const types of Object.values(pending)) {
        const counts = Object.values(types).sort((x, y) => x - y);
        expect(counts[0]).toBe(1);
        expect(counts[counts.length - 1]).toBeGreaterThanOrEqual(3);
      }

      // The engine made them: four published workflows (workflow_publish audits each one), and every request opened
      // with Gabriela's submit; the one with a history reads submit, Laura's comment and send-back, Gabriela's resubmission.
      const { rows: published } = await db.query<{ code: string }>(
        `SELECT d.code FROM public.workflow_definitions d
         WHERE d.tenant_id = $1 AND d.code = ANY($2::text[]) AND d.status = 'published' AND d.version = 1
           AND EXISTS (SELECT 1 FROM public.audit_logs l WHERE l.action = 'WORKFLOW_PUBLISHED' AND l.entity_id = d.id::text)`,
        [TENANT, CODES],
      );
      expect(published.map((p) => p.code).sort()).toEqual(CODES);
      const { rows: [starts] } = await db.query<{ n: number; by_gabriela: number }>(
        `SELECT count(*)::int AS n, count(*) FILTER (WHERE first.actor_user_id = $3)::int AS by_gabriela
         FROM public.workflow_requests r JOIN public.workflow_definitions d ON d.id = r.definition_id
         CROSS JOIN LATERAL (SELECT a.action, a.actor_user_id FROM public.workflow_actions a WHERE a.request_id = r.id
                             ORDER BY a.created_at, a.id LIMIT 1) first
         WHERE r.tenant_id = $1 AND d.code = ANY($2::text[]) AND first.action = 'submit'`,
        [TENANT, CODES, GABRIELA],
      );
      expect(starts).toEqual({ n: 9, by_gabriela: 9 });
      const { rows: history } = await db.query<{ action: string; actor: string; comment: string | null }>(
        `SELECT a.action::text AS action, a.actor_user_id::text AS actor, a.comment
         FROM public.workflow_actions a
         WHERE a.request_id = (SELECT x.request_id FROM public.workflow_actions x JOIN public.workflow_requests r ON r.id = x.request_id
                               JOIN public.workflow_definitions d ON d.id = r.definition_id
                               WHERE d.tenant_id = $1 AND d.code = 'pasada-puesto-laura' AND x.action = 'send_back')
         ORDER BY a.created_at, a.id`,
        [TENANT],
      );
      expect(history.map((h) => [h.action, h.actor])).toEqual([
        ["submit", GABRIELA],
        ["comment", LAURA],
        ["send_back", LAURA],
        ["submit", GABRIELA],
      ]);
      expect(history.slice(1).every((h) => (h.comment ?? "").length > 0)).toBe(true);

      // A refusal never removes a pasada in place.
      const e2e = await otherAuthUser(`pasada-${randomUUID().slice(0, 8)}@e2e.scaliahr.test`);
      try {
        const refused = await script(crearArgs());
        expect(refused.code).toBe(1);
        expect(refused.stderr).toContain("there are e2e accounts");
        expect(await accountIds()).toHaveLength(4);
      } finally {
        await db.query("DELETE FROM auth.users WHERE id = $1", [e2e]);
      }

      // The cleanup: nothing of the pasada is left, and nothing else changed.
      const { rows: requestRows } = await db.query<{ id: string }>(
        "SELECT r.id::text AS id FROM public.workflow_requests r JOIN public.workflow_definitions d ON d.id = r.definition_id WHERE d.tenant_id = $1 AND d.code = ANY($2::text[])",
        [TENANT, CODES],
      );
      const requests = requestRows.map((r) => r.id);
      expect(requests).toHaveLength(9);
      const { rows: [notices] } = await db.query<{ n: number }>("SELECT count(*)::int AS n FROM public.notification_outbox WHERE workflow_request_id = ANY($1::uuid[])", [requests]);
      expect(notices.n).toBeGreaterThan(0);
      const cleaned = await limpiar();
      expect(cleaned.stdout).toContain("4 cuentas");
      const { rows: [left] } = await db.query(
        `SELECT (SELECT count(*) FROM auth.users WHERE email LIKE '%@pasada.scaliahr.test' OR id = ANY($2::uuid[]))::int AS accounts,
                (SELECT count(*) FROM auth.sessions WHERE user_id = ANY($2::uuid[]))::int AS sessions,
                (SELECT count(*) FROM auth.mfa_factors WHERE user_id = ANY($2::uuid[]))::int AS factors,
                (SELECT count(*) FROM auth.identities WHERE user_id = ANY($2::uuid[]))::int AS identities,
                (SELECT count(*) FROM public.user_tenant_memberships WHERE user_id = ANY($2::uuid[]))::int AS memberships,
                (SELECT count(*) FROM public.user_settings WHERE user_id = ANY($2::uuid[]))::int AS settings,
                (SELECT count(*) FROM public.users WHERE id = ANY($3::uuid[]) AND auth_uid IS NOT NULL)::int AS linked,
                (SELECT count(*) FROM public.workflow_definitions WHERE tenant_id = $1 AND code = ANY($5::text[]))::int AS workflows,
                (SELECT count(*) FROM public.workflow_requests WHERE id = ANY($4::uuid[]))::int AS requests,
                (SELECT count(*) FROM public.workflow_actions WHERE request_id = ANY($4::uuid[]))::int AS log,
                (SELECT count(*) FROM public.workflow_request_assignees WHERE request_id = ANY($4::uuid[]))::int AS assignments,
                (SELECT count(*) FROM public.notification_outbox WHERE workflow_request_id = ANY($4::uuid[]))::int AS notices`,
        [TENANT, ids, Object.values(PEOPLE).map((p) => p.userId), requests, CODES],
      );
      expect(left).toEqual({
        accounts: 0,
        sessions: 0,
        factors: 0,
        identities: 0,
        memberships: 0,
        settings: 0,
        linked: 0,
        workflows: 0,
        requests: 0,
        log: 0,
        assignments: 0,
        notices: 0,
      });
      expect(await everythingElse()).toEqual(before);
      const { rows: survivors } = await db.query<{ id: string }>("SELECT id::text AS id FROM public.workflow_definitions WHERE id = ANY($1::uuid[])", [[foreign, sibling]]);
      expect(survivors.map((r) => r.id).sort()).toEqual([foreign, sibling].sort());
      const { rows: [kept] } = await db.query(
        `SELECT (SELECT count(*) FROM public.workflow_requests WHERE id = $1)::int AS request,
                (SELECT count(*) FROM public.workflow_actions WHERE request_id = $1)::int AS log,
                (SELECT count(*) FROM public.workflow_request_assignees WHERE request_id = $1)::int AS assignments,
                (SELECT count(*) FROM public.notification_outbox WHERE workflow_request_id = $1)::int AS notices`,
        [foreignRequest],
      );
      expect(kept.request).toBe(1);
      expect(kept.log).toBeGreaterThan(0);
      expect(kept.assignments).toBeGreaterThan(0);
      expect(kept.notices).toBeGreaterThan(0);

      // Cleaning an already clean stack is fine.
      const again = await limpiar();
      expect(again.stdout).toContain("0 cuentas");
    } finally {
      await db.query("DELETE FROM public.workflow_steps WHERE definition_id = $1", [sibling]);
      await db.query("DELETE FROM public.workflow_definitions WHERE id = $1", [sibling]);
    }
  });
});

/** The repository's working tree, to show the script wrote nothing into it. */
function gitStatus(): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile("git", ["status", "--porcelain", "--untracked-files=all"], { cwd: path.resolve(__dirname, "../../../..") }, (error, stdout) =>
      error ? reject(new Error("git status failed")) : resolve(String(stdout)),
    );
  });
}
