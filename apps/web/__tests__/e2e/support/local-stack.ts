// D59 (Phase 10, PR 7): what the phase's end-to-end test reads besides the
// browser, on the LOCAL stack only. The database, as postgres: to start a
// request the way the change flows will (workflow_start() with the
// initiator's claims, as scripts/e2e-accounts.mjs does; no screen starts one
// yet) and to read the outbox rows the worker closed. Mailpit, the local email
// adapter (D20): the email of each sent row, found by its Message-ID (the
// row's id). scripts/e2e.sh passes both URLs from `supabase status`; anything
// but a loopback host is refused. Nothing read here goes into a step title.
import { expect } from "@playwright/test";
import pg from "pg";
import { z } from "zod";

const LOOPBACK = new Set(["127.0.0.1", "localhost", "[::1]"]);

function localUrl(name: "E2E_DB_URL" | "E2E_MAILPIT_URL" | "E2E_AUTH_URL"): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set: run the suite with npm run e2e (scripts/e2e.sh)`);
  const url = new URL(value);
  // No query either: libpq-style parameters (?host=…) could point the connection elsewhere.
  if (!LOOPBACK.has(url.hostname) || url.search !== "") throw new Error(`${name} must point to the local stack`);
  return value;
}

export async function withDb<T>(fn: (db: pg.Client) => Promise<T>): Promise<T> {
  const db = new pg.Client({ connectionString: localUrl("E2E_DB_URL") });
  // An idle connection's error fails the call in progress, not the whole run.
  db.on("error", () => {});
  await db.connect();
  try {
    return await fn(db);
  } finally {
    await db.end();
  }
}

const DEMO_TENANT = "a0000000-0000-0000-0000-000000000001";

/** Starts a request of the published workflow `code` as the employee `initiatorId` (their session's claims), about `subjectId`. */
export async function startRequestAs(initiatorId: string, code: string, subjectId: string): Promise<string> {
  return withDb(async (db) => {
    await db.query("BEGIN");
    try {
      const { rows: [user] } = await db.query<{ auth_uid: string | null }>(
        "SELECT auth_uid FROM public.users WHERE tenant_id = $1 AND id = $2",
        [DEMO_TENANT, initiatorId],
      );
      if (!user?.auth_uid) throw new Error("the initiator has no account");
      await db.query("SELECT set_config('request.jwt.claims', $1, true)", [
        JSON.stringify({ sub: user.auth_uid, tenant_id: DEMO_TENANT, role: "authenticated" }),
      ]);
      const { rows: [row] } = await db.query<{ id: string }>("SELECT public.workflow_start($1, gen_random_uuid(), $2, NULL)::text AS id", [code, subjectId]);
      await db.query("COMMIT");
      return row.id;
    } catch (error) {
      await db.query("ROLLBACK").catch(() => {});
      throw error;
    }
  });
}

/** Where the worker sends a person's notices: their address in public.users (not their sign-in account's). */
export async function userEmail(userId: string): Promise<string> {
  return withDb(async (db) => {
    const { rows } = await db.query<{ email: string }>("SELECT email FROM public.users WHERE tenant_id = $1 AND id = $2", [DEMO_TENANT, userId]);
    if (!rows[0]) throw new Error("no such person");
    return rows[0].email;
  });
}

export type OutboxRow = { id: string; channel: "email" | "push"; status: "pending" | "sent" | "failed" | "suppressed"; errorCode: string | null };

/** The outbox rows of one notice (a request, an event and a recipient): one per channel, the newest first. */
export async function outboxRows(requestId: string, event: string, recipientId: string): Promise<OutboxRow[]> {
  return withDb(async (db) => {
    const { rows } = await db.query<{ id: string; channel: OutboxRow["channel"]; status: OutboxRow["status"]; error_code: string | null }>(
      `SELECT id, channel, status, error_code FROM public.notification_outbox
       WHERE tenant_id = $1 AND workflow_request_id = $2 AND event_type = $3 AND recipient_user_id = $4
       ORDER BY created_at DESC, channel`,
      [DEMO_TENANT, requestId, event, recipientId],
    );
    return rows.map((r) => ({ id: r.id, channel: r.channel, status: r.status, errorCode: r.error_code }));
  });
}

/**
 * The newest notice's two rows, once the worker closed both (its relay runs
 * every 5 s): «email:sent push:suppressed(preference.off)», say. `count`
 * says how many notices of that kind the request has had.
 */
export async function closedNotice(requestId: string, event: string, recipientId: string): Promise<{ count: number; email: OutboxRow; push: OutboxRow }> {
  const rows = await outboxRows(requestId, event, recipientId);
  const email = rows.find((r) => r.channel === "email");
  const push = rows.find((r) => r.channel === "push");
  if (!email || !push || email.status === "pending" || push.status === "pending") throw new Error("not closed yet");
  // Each notice is one email row and one push row (workflow_notify): an odd count is a notice half written.
  if (rows.length % 2 !== 0) throw new Error("a notice without its pair of rows");
  return { count: rows.length / 2, email, push };
}

/** How a closed row reads in an assertion: its status, and the code of a suppressed or failed one. */
export const outcome = (row: OutboxRow): string => (row.errorCode ? `${row.status}(${row.errorCode})` : row.status);

export type Email = { to: string[]; subject: string; text: string; listUnsubscribe: string | null };

type MailpitSummary = { ID: string; MessageID: string; Created: string };

async function mailpitSearch(query: string): Promise<MailpitSummary[]> {
  const base = localUrl("E2E_MAILPIT_URL");
  const search = await fetch(`${base}/api/v1/search?query=${encodeURIComponent(query)}`, { redirect: "error" });
  if (!search.ok) throw new Error(`Mailpit search answered ${search.status}`);
  return ((await search.json()) as { messages: MailpitSummary[] }).messages;
}

async function mailpitEmail(id: string): Promise<Email> {
  const base = localUrl("E2E_MAILPIT_URL");
  const json = async <T>(path: string): Promise<T> => {
    const response = await fetch(`${base}${path}`, { redirect: "error" });
    if (!response.ok) throw new Error(`Mailpit ${path.split("/").slice(0, 4).join("/")} answered ${response.status}`);
    return (await response.json()) as T;
  };
  const [message, headers] = await Promise.all([
    json<{ To: { Address: string }[] | null; Subject: string; Text: string }>(`/api/v1/message/${id}`),
    json<Record<string, string[]>>(`/api/v1/message/${id}/headers`),
  ]);
  return {
    to: (message.To ?? []).map((t) => t.Address),
    subject: message.Subject,
    text: message.Text,
    listUnsubscribe: headers["List-Unsubscribe"]?.[0] ?? null,
  };
}

/** The email Mailpit received for an outbox row (its Message-ID carries the row's id), or null if none. */
export async function emailOf(outboxId: string): Promise<Email | null> {
  const summary = (await mailpitSearch(`message-id:"${outboxId}"`)).find((m) => m.MessageID.startsWith(outboxId));
  return summary ? mailpitEmail(summary.ID) : null;
}

/**
 * D68 (PR 6d-1): the emails Mailpit received for an address with a subject since a moment, oldest first. For the
 * emails of an email.send job (the lock warning), which have no outbox row to find them by. The moment is the
 * database's clock, a second earlier, as Mailpit's and the database's clocks are the same machine's.
 */
export async function emailsTo(address: string, subject: string, since: Date): Promise<Email[]> {
  const found = await mailpitSearch(`to:"${address}" subject:"${subject}"`);
  const recent = found.filter((m) => Date.parse(m.Created) >= since.getTime() - 1_000).reverse();
  return Promise.all(recent.map((m) => mailpitEmail(m.ID)));
}

/**
 * D68 (PR 6e-3): the email of `subject` since `since` to each of `addresses`, in their order, once every one has
 * arrived. The worker takes one email job every 2 s (pg-boss's default), in no set order, so a notice to every
 * Owner takes about 2 s an Owner: the wait is for all of them at once, 30 s and 3 s an address, not 30 s for each
 * in turn. Exactly one each: a second one fails the wait as a missing one does.
 */
export async function oneEmailEach(addresses: readonly string[], subject: string, since: Date): Promise<Email[]> {
  let found: Email[][] = [];
  await expect
    .poll(
      async () => {
        found = await Promise.all(addresses.map((address) => emailsTo(address, subject, since)));
        return found.map((emails) => emails.length);
      },
      { timeout: 30_000 + 3_000 * addresses.length, message: `one email «${subject}» to each of ${addresses.join(", ")}` },
    )
    .toEqual(addresses.map(() => 1));
  return found.map(([email]) => email!);
}

/**
 * D66 (PR 5g): removes the demo tenant's notice texts, every version, so the
 * notices go back to the platform's text. The notices' texts e2e calls it
 * when it ends, so a test that stops halfway does not leave its text for the
 * suites after it; scripts/e2e-accounts.mjs does the same before and after
 * the run. As postgres: the table's guard stops inserts and updates, not a
 * delete.
 */
export async function removeNoticeTexts(): Promise<void> {
  await withDb((db) => db.query("DELETE FROM public.notification_templates WHERE tenant_id = $1", [DEMO_TENANT]));
}

/**
 * D68 (PR 6b-2): a session of the person opened on local Auth itself, as another device would: not through the
 * app's login, whose IP bucket (login_ip, 20 a minute) the login setup has nearly spent. Its refresh token.
 */
export async function authSession(email: string, password: string): Promise<string> {
  const response = await authPost("token?grant_type=password", { email, password });
  const body = TokenAnswer.safeParse(await response.json().catch(() => null));
  if (!response.ok || !body.success) throw new Error(`local Auth refused the sign-in (HTTP ${response.status})`);
  return body.data.refresh_token;
}

/**
 * Local Auth's answer to renewing the session of a refresh token: its status, and its error code when it refuses
 * (a revoked session: 400 refresh_token_not_found), so a limit or a failure of Auth never reads as a closed session.
 */
export async function authRenewal(refreshToken: string): Promise<{ status: number; code: string | null }> {
  const response = await authPost("token?grant_type=refresh_token", { refresh_token: refreshToken });
  if (response.ok) return { status: response.status, code: null };
  const body = AuthRefusal.safeParse(await response.json().catch(() => null));
  return { status: response.status, code: body.success ? body.data.error_code : null };
}

const TokenAnswer = z.object({ refresh_token: z.string().min(1) });
const AuthRefusal = z.object({ error_code: z.string() });

function authPost(path: string, body: Record<string, string>): Promise<Response> {
  const key = process.env.E2E_ANON_KEY;
  if (!key) throw new Error("E2E_ANON_KEY is not set: run the suite with npm run e2e (scripts/e2e.sh)");
  return fetch(new URL(`auth/v1/${path}`, `${localUrl("E2E_AUTH_URL").replace(/\/$/, "")}/`), {
    method: "POST",
    headers: { apikey: key, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}
