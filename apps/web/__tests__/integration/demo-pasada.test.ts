import { execFile } from "node:child_process";
import path from "node:path";
import { promisify } from "node:util";
import pg from "pg";
import { generateSync } from "otplib";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { integrationEnv } from "./helpers/env";

/**
 * Phase 10, PR 7 (the user's decision of 2026-12-01): `npm run demo:pasada`
 * readies the local stack for the manual pass with screen readers, and
 * `npm run demo:pasada:limpiar` undoes it (docs/RUNBOOK.md §12). Against the
 * local database: the script refuses any other one before touching anything;
 * it creates four accounts that sign in with the passwords it printed (the
 * admin with her TOTP secret too), and pending requests through the D59
 * engine, of two types for Laura and for Pedro, one with a comment and a
 * send-back in its log; run again it starts over; the cleanup leaves nothing.
 * Running it removes a pasada the local stack had (RUNBOOK §12.5).
 */

const env = integrationEnv();
const run = promisify(execFile);
const SCRIPT = path.resolve(__dirname, "../../../../scripts/demo-pasada.mjs");
const TENANT = "a0000000-0000-0000-0000-000000000001";
const person = (n: number) => `e0000000-0000-0000-0000-${String(n).padStart(12, "0")}`;
const PEOPLE = {
  "empleada@pasada.scaliahr.test": { userId: person(11), appRole: "employee" },
  "admin@pasada.scaliahr.test": { userId: person(4), appRole: "hr_admin" },
  "aprobadora@pasada.scaliahr.test": { userId: person(6), appRole: "employee" },
  "jefe@pasada.scaliahr.test": { userId: person(5), appRole: "employee" },
} as const;
type Email = keyof typeof PEOPLE;
const LAURA = person(6);
const PEDRO = person(5);
const GABRIELA = person(11);

const db = new pg.Client({ connectionString: env.dbUrl });

beforeAll(async () => {
  await db.connect();
});

afterAll(async () => {
  try {
    // Whatever a failed assertion left behind.
    await run("node", [SCRIPT, "limpiar", env.dbUrl]).catch(() => {});
  } finally {
    await db.end();
  }
});

const crear = () => run("node", [SCRIPT, "crear", env.dbUrl, env.prismaAppDbUrl, env.supabaseUrl, env.serviceKey, env.anonKey]);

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
const aal = (token: string) => JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString("utf-8")).aal as string;

async function accountIds(): Promise<string[]> {
  const { rows } = await db.query<{ id: string }>("SELECT id::text AS id FROM auth.users WHERE email LIKE '%@pasada.scaliahr.test'");
  return rows.map((r) => r.id);
}

/** approver → object type → requests waiting on them, read straight from the tables. */
async function pendingByApprover(): Promise<Record<string, Record<string, number>>> {
  const { rows } = await db.query<{ approver: string; object_type: string; n: number }>(
    `SELECT a.user_id::text AS approver, r.object_type, count(*)::int AS n
     FROM public.workflow_request_assignees a
     JOIN public.workflow_requests r ON r.id = a.request_id
     JOIN public.workflow_definitions d ON d.id = r.definition_id
     WHERE a.tenant_id = $1 AND d.code LIKE 'pasada-%' AND r.status = 'pending' AND a.released_at IS NULL
     GROUP BY 1, 2`,
    [TENANT],
  );
  const out: Record<string, Record<string, number>> = {};
  for (const r of rows) out[r.approver] = { ...out[r.approver], [r.object_type]: r.n };
  return out;
}

describe("demo:pasada (Phase 10, PR 7; RUNBOOK §12)", () => {
  it("refuses a non-local database or Supabase, or an engine connection that is not prisma_app, before touching anything", async () => {
    const before = await accountIds();
    const refused = async (args: string[], message: string) => {
      const error = await run("node", [SCRIPT, ...args]).then(
        () => null,
        (e: { code: number; stderr: string }) => e,
      );
      expect(error?.code).toBe(1);
      expect(error?.stderr).toContain(message);
    };
    // A documentation address: without the guard, the script would hang trying to reach it.
    await refused(["crear", "postgresql://postgres:x@203.0.113.10:5432/postgres", env.prismaAppDbUrl, env.supabaseUrl, "k", "k"], "non-local database");
    await refused(["crear", env.dbUrl, env.prismaAppDbUrl, "https://abc.supabase.co", "k", "k"], "non-local Supabase");
    await refused(["crear", env.dbUrl, env.dbUrl, env.supabaseUrl, "k", "k"], "must be prisma_app");
    await refused(["limpiar", "postgresql://postgres:x@203.0.113.10:5432/postgres"], "non-local database");
    await refused(["limpiar", `${env.dbUrl}?host=203.0.113.10`], "query parameters");
    expect(await accountIds()).toEqual(before);
  });

  it("creates the accounts and the pending requests through the engine, starts over when run again, and the cleanup leaves nothing", async () => {
    const first = printed((await crear()).stdout);
    const { stdout } = await crear();
    const second = printed(stdout);

    // Four accounts, each linked to its person with its role; the second run made new passwords.
    expect(Object.keys(second.passwords).sort()).toEqual(Object.keys(PEOPLE).sort());
    const ids = await accountIds();
    expect(ids).toHaveLength(4);
    const { rows: links } = await db.query<{ email: string; user_id: string; app_role: string }>(
      `SELECT u.email, p.id::text AS user_id, m.app_role::text AS app_role
       FROM auth.users u JOIN public.users p ON p.auth_uid = u.id
       JOIN public.user_tenant_memberships m ON m.user_id = u.id AND m.tenant_id = $1
       WHERE u.email LIKE '%@pasada.scaliahr.test'`,
      [TENANT],
    );
    expect(Object.fromEntries(links.map((l) => [l.email, { userId: l.user_id, appRole: l.app_role }]))).toEqual(PEOPLE);
    for (const [email, password] of Object.entries(second.passwords)) {
      expect(password.length).toBeGreaterThanOrEqual(20);
      expect(password).not.toBe(first.passwords[email as Email]);
    }
    expect((await signIn("empleada@pasada.scaliahr.test", first.passwords["empleada@pasada.scaliahr.test"])).status).toBe(400);

    // Each printed password signs in; the admin reaches AAL2 with the printed TOTP secret.
    for (const [email, password] of Object.entries(second.passwords)) {
      const session = await signIn(email, password);
      expect(session.status, email).toBe(200);
      if (email !== "admin@pasada.scaliahr.test") continue;
      const token = session.json.access_token as string;
      expect(aal(token)).toBe("aal1");
      expect(second.totpUri).toMatch(/^otpauth:\/\/totp\//);
      expect(second.totpUri).toContain(`secret=${second.totpSecret}`);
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
      [LAURA]: { ec_job_information: 4, pasada_ausencia: 1 },
      [PEDRO]: { ec_job_information: 3, pasada_ausencia: 1 },
    });
    for (const types of Object.values(pending)) {
      const counts = Object.values(types).sort((a, b) => a - b);
      expect(counts[0]).toBe(1);
      expect(counts[counts.length - 1]).toBeGreaterThanOrEqual(3);
    }

    // The engine made them: four published workflows (workflow_publish audits each one, as the admin's session), and
    // every request opened with Gabriela's submit; the one with a history has her comment-free start, Laura's comment
    // and send-back, and Gabriela's resubmission.
    const { rows: published } = await db.query<{ code: string; version: number }>(
      `SELECT d.code, d.version FROM public.workflow_definitions d
       WHERE d.tenant_id = $1 AND d.code LIKE 'pasada-%' AND d.status = 'published'
         AND EXISTS (SELECT 1 FROM public.audit_logs l WHERE l.action = 'WORKFLOW_PUBLISHED' AND l.entity_id = d.id::text)`,
      [TENANT],
    );
    expect(published.map((p) => p.code).sort()).toEqual(["pasada-ausencia-laura", "pasada-ausencia-pedro", "pasada-puesto-laura", "pasada-puesto-pedro"]);
    const { rows: starts } = await db.query<{ n: number; by_gabriela: number }>(
      `SELECT count(*)::int AS n, count(*) FILTER (WHERE first.actor_user_id = $2)::int AS by_gabriela
       FROM public.workflow_requests r JOIN public.workflow_definitions d ON d.id = r.definition_id
       CROSS JOIN LATERAL (SELECT a.action, a.actor_user_id FROM public.workflow_actions a WHERE a.request_id = r.id
                           ORDER BY a.created_at, a.id LIMIT 1) first
       WHERE r.tenant_id = $1 AND d.code LIKE 'pasada-%' AND first.action = 'submit'`,
      [TENANT, GABRIELA],
    );
    expect(starts[0]).toEqual({ n: 9, by_gabriela: 9 });
    const { rows: history } = await db.query<{ action: string; actor: string; comment: string | null }>(
      `SELECT a.action::text AS action, a.actor_user_id::text AS actor, a.comment
       FROM public.workflow_actions a
       WHERE a.request_id = (SELECT request_id FROM public.workflow_actions x JOIN public.workflow_requests r ON r.id = x.request_id
                             JOIN public.workflow_definitions d ON d.id = r.definition_id
                             WHERE d.code = 'pasada-puesto-laura' AND x.action = 'send_back')
       ORDER BY a.created_at, a.id`,
    );
    expect(history.map((h) => [h.action, h.actor])).toEqual([
      ["submit", GABRIELA],
      ["comment", LAURA],
      ["send_back", LAURA],
      ["submit", GABRIELA],
    ]);
    expect(history.slice(1).every((h) => (h.comment ?? "").length > 0)).toBe(true);

    // The cleanup: no account, session, factor, membership or link; no workflow, request, log, assignment or notice of the pasada.
    const { rows: requestRows } = await db.query<{ id: string }>(
      "SELECT r.id::text AS id FROM public.workflow_requests r JOIN public.workflow_definitions d ON d.id = r.definition_id WHERE d.code LIKE 'pasada-%'",
    );
    const requests = requestRows.map((r) => r.id);
    expect(requests).toHaveLength(9);
    const { rows: [notices] } = await db.query<{ n: number }>("SELECT count(*)::int AS n FROM public.notification_outbox WHERE workflow_request_id = ANY($1::uuid[])", [requests]);
    expect(notices.n).toBeGreaterThan(0);
    const { stdout: cleaned } = await run("node", [SCRIPT, "limpiar", env.dbUrl]);
    expect(cleaned).toContain("4 cuentas");
    const { rows: [left] } = await db.query(
      `SELECT (SELECT count(*) FROM auth.users WHERE email LIKE '%@pasada.scaliahr.test' OR id = ANY($2::uuid[]))::int AS accounts,
              (SELECT count(*) FROM auth.sessions WHERE user_id = ANY($2::uuid[]))::int AS sessions,
              (SELECT count(*) FROM auth.mfa_factors WHERE user_id = ANY($2::uuid[]))::int AS factors,
              (SELECT count(*) FROM auth.identities WHERE user_id = ANY($2::uuid[]))::int AS identities,
              (SELECT count(*) FROM public.user_tenant_memberships WHERE user_id = ANY($2::uuid[]))::int AS memberships,
              (SELECT count(*) FROM public.user_settings WHERE user_id = ANY($2::uuid[]))::int AS settings,
              (SELECT count(*) FROM public.users WHERE id = ANY($3::uuid[]) AND auth_uid IS NOT NULL)::int AS linked,
              (SELECT count(*) FROM public.workflow_definitions WHERE tenant_id = $1 AND code LIKE 'pasada-%')::int AS workflows,
              (SELECT count(*) FROM public.workflow_requests WHERE tenant_id = $1 AND object_type = 'pasada_ausencia')::int AS ausencias,
              (SELECT count(*) FROM public.workflow_requests WHERE id = ANY($4::uuid[]))::int AS requests,
              (SELECT count(*) FROM public.workflow_actions WHERE request_id = ANY($4::uuid[]))::int AS log,
              (SELECT count(*) FROM public.workflow_request_assignees WHERE request_id = ANY($4::uuid[]))::int AS assignments,
              (SELECT count(*) FROM public.notification_outbox WHERE workflow_request_id = ANY($4::uuid[]))::int AS notices`,
      [TENANT, ids, Object.values(PEOPLE).map((p) => p.userId), requests],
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
      ausencias: 0,
      requests: 0,
      log: 0,
      assignments: 0,
      notices: 0,
    });
  }, 120_000);
});
