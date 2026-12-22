import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createHash, randomUUID } from "node:crypto";
import http from "node:http";
import type net from "node:net";
import pg from "pg";
import type { PgBoss } from "pg-boss";
import { contrastRatio, createSmtpTransport, NAME_TEXT, textContrastMinimum, type EmailJobInput, type OutgoingEmail } from "@scaliahr/email";
import { createObjectStore, storageConfigFromEnv } from "@scaliahr/storage";
// The producer the web app uses (apps/web/src/lib/email), so this suite covers
// the whole path: web → email.send → worker → SMTP adapter → Mailpit (D20).
import { createEmailQueue } from "../../../web/src/lib/email/index.js";
import { brandingFromDb, deliverEmail, EMAIL_LOGO_TIMEOUT_MS } from "../../src/email.js";
import { QUEUES } from "../../src/queues.js";
import { startWorker } from "../../src/worker.js";
import { png, publishTheme } from "./theme-fixture.js";

function localUrl(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is missing: source scripts/supabase-test-env.sh first.`);
  if (!["127.0.0.1", "localhost"].includes(new URL(value).hostname)) {
    throw new Error(`${name} must point to the local Supabase stack`);
  }
  return value;
}

const workerUrl = localUrl("WORKER_TEST_DB_URL");
const enqueuerUrl = localUrl("EMAIL_ENQUEUER_TEST_DB_URL");
const adminUrl = localUrl("SUPABASE_TEST_DB_URL");
const mailpitUrl = localUrl("MAILPIT_URL");
const smtpPort = Number(process.env.MAILPIT_SMTP_PORT);
if (!Number.isInteger(smtpPort)) throw new Error("MAILPIT_SMTP_PORT is missing: source scripts/supabase-test-env.sh first.");

localUrl("STORAGE_S3_URL");
const storageConfig = storageConfigFromEnv(process.env);
const store = createObjectStore(storageConfig);

const APP = "http://localhost:3000";
const admin = new pg.Client({ connectionString: adminUrl });
const queue = createEmailQueue(enqueuerUrl);
// PR 7e-2b (D18): each tenant's published theme, as the emails read it.
const tenants = {
  branded: randomUUID(),
  plain: randomUUID(),
  suspended: randomUUID(),
  preset: randomUUID(),
  darkOnly: randomUUID(),
  noCopy: randomUUID(),
  missing: randomUUID(),
  mismatch: randomUUID(),
  draftOnly: randomUUID(),
};
const mailpitIds: string[] = [];
const writtenKeys: string[] = [];
/** The copy of tenants.branded: 300 × 80, drawn at 150 × 40. */
const brandedCopy = png(300, 80);
const logged: string[] = [];
const sha256Hex = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
let worker: PgBoss;

interface MailpitPart {
  PartID: string;
  FileName: string;
  ContentType: string;
  ContentID: string;
  Size: number;
  Checksums: { SHA256: string };
}

interface MailpitMessage {
  ID: string;
  Subject: string;
  From: { Address: string };
  To: { Address: string }[];
  HTML: string;
  Text: string;
  Inline: MailpitPart[];
  Attachments: MailpitPart[];
}

/** The email.logo_omitted lines the worker logged for `tenantId` (PR 7e-2b). */
function omittedFor(tenantId: string): { reason: string; error?: { name: string; message: string; code?: string } }[] {
  return logged
    .filter((line) => line.includes('"event":"email.logo_omitted"'))
    .map((line) => JSON.parse(line) as { tenantId: string; reason: string; error?: { name: string; message: string; code?: string } })
    .filter((entry) => entry.tenantId === tenantId)
    .map(({ reason, error }) => ({ reason, ...(error && { error }) }));
}

/** The company name in the header, as the template draws it without a logo; `null` when it is not there in text. */
function nameColorIn(html: string, name: string): string | null {
  const match = new RegExp(`<p style="font-size:20px;line-height:24px;color:(#[0-9A-Fa-f]{6});font-weight:700;[^"]*">${name}</p>`).exec(html);
  return match?.[1] ?? null;
}

async function messagesTo(address: string): Promise<{ ID: string }[]> {
  const res = await fetch(`${mailpitUrl}/api/v1/search?query=${encodeURIComponent(`to:"${address}"`)}`);
  if (!res.ok) throw new Error(`Mailpit search failed: ${res.status}`);
  return ((await res.json()) as { messages: { ID: string }[] }).messages;
}

async function finalState(id: string): Promise<string> {
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    const job = await worker.getJobById(QUEUES.email, id);
    if (job && ["completed", "failed"].includes(job.state)) return job.state;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(`email job ${id} did not finish`);
}

/** A message's headers as Mailpit stored them; names are matched without regard to case. */
async function headersOf(id: string): Promise<(name: string) => string[] | undefined> {
  const res = await fetch(`${mailpitUrl}/api/v1/message/${id}/headers`);
  if (!res.ok) throw new Error(`Mailpit headers failed: ${res.status}`);
  const headers = (await res.json()) as Record<string, string[]>;
  return (name) => Object.entries(headers).find(([key]) => key.toLowerCase() === name.toLowerCase())?.[1];
}

/** The email.send jobs that name their recipient, without it (a password_reset_request names an account). */
type AddressedJob = EmailJobInput extends infer J ? (J extends { to: string } ? Omit<J, "to"> : never) : never;

/** Enqueues through the web producer and returns what Mailpit received. */
async function deliver(job: AddressedJob): Promise<{ to: string; messages: MailpitMessage[] }> {
  const to = `it-${randomUUID()}@example.test`;
  const id = await queue.enqueue({ ...job, to } as EmailJobInput);
  expect(await finalState(id)).toBe("completed");
  return { to, messages: await received(to) };
}

async function received(to: string): Promise<MailpitMessage[]> {
  const found = await messagesTo(to);
  mailpitIds.push(...found.map((m) => m.ID));
  return Promise.all(found.map(async (m) => (await (await fetch(`${mailpitUrl}/api/v1/message/${m.ID}`)).json()) as MailpitMessage));
}

beforeAll(async () => {
  await admin.connect();
  const names: Record<keyof typeof tenants, string> = {
    branded: "Mailpit Branded",
    plain: "Mailpit Plain",
    suspended: "Mailpit Suspended",
    preset: "Mailpit Preset",
    darkOnly: "Mailpit Dark",
    noCopy: "Mailpit NoCopy",
    missing: "Mailpit Missing",
    mismatch: "Mailpit Mismatch",
    draftOnly: "Mailpit Draft",
  };
  for (const [label, id] of Object.entries(tenants) as [keyof typeof tenants, string][]) {
    await admin.query("INSERT INTO public.tenants (id, name, slug, suspended_at) VALUES ($1, $2, $3, $4)", [
      id,
      names[label],
      `it-${id.slice(0, 8)}`,
      label === "suspended" ? new Date() : null,
    ]);
  }
  await admin.query(
    `INSERT INTO public.system_configurations (tenant_id, key, value_json) VALUES
       ($1, 'platform.locale', '"es"'),
       ($2, 'platform.locale', '"en"')`,
    [tenants.branded, tenants.plain],
  );
  // PR 7e-2b: company.branding is retired; a row that comes back is ignored (the plain tenant keeps Scalia's brand).
  await admin.query(
    `INSERT INTO public.system_configurations (tenant_id, key, value_json)
     VALUES ($1, 'company.branding', '{"logoUrl":"https://cdn.example.test/logo.png","primaryColor":"#0F766E"}')`,
    [tenants.plain],
  );
  const copy = (bytes: Buffer, width: number, height: number) => ({ copy: { png: bytes, width, height } });
  await publishTheme(admin, store, writtenKeys, tenants.branded, { primary: "#0f766e", light: copy(brandedCopy, 300, 80) });
  await publishTheme(admin, store, writtenKeys, tenants.preset, { preset: "editorial", primary: null });
  await publishTheme(admin, store, writtenKeys, tenants.darkOnly, { primary: "#0f766e", dark: true });
  await publishTheme(admin, store, writtenKeys, tenants.noCopy, { primary: "#0f766e", light: { copy: null } });
  await publishTheme(admin, store, writtenKeys, tenants.missing, { light: { copy: { png: png(120, 40), width: 120, height: 40, stored: false } } });
  await publishTheme(admin, store, writtenKeys, tenants.mismatch, { light: { copy: { png: png(120, 40), width: 120, height: 40, sha256: "0".repeat(64) } } });
  await publishTheme(admin, store, writtenKeys, tenants.draftOnly, { primary: "#0f766e", status: "draft", light: copy(png(120, 40), 120, 40) });
  await publishTheme(admin, store, writtenKeys, tenants.suspended, { primary: "#0f766e", light: copy(png(120, 40), 120, 40) });

  for (const method of ["log", "error"] as const) {
    const original = console[method].bind(console);
    vi.spyOn(console, method).mockImplementation((...args: unknown[]) => {
      logged.push(args.map(String).join(" "));
      original(...args);
    });
  }
  worker = await startWorker({
    databaseUrl: workerUrl,
    email: { smtp: { host: "127.0.0.1", port: smtpPort }, from: "no-reply@scaliahr.localhost", appBaseUrl: APP, linkSecret: "test-link-secret-0000000000000000000000000000000" },
    backupDir: "/nonexistent",
    // Unused here: no job in this suite is a password_reset_request (D68).
    auth: { url: "http://127.0.0.1:1", anonKey: "unused-anon-key-for-tests-0000" },
    // PR 7e-2b: the emails read their logo from the local Storage.
    storage: storageConfig,
  });
});

beforeEach(() => {
  logged.length = 0;
});

afterAll(async () => {
  await queue.stop();
  await worker?.stop({ graceful: true, timeout: 5_000 });
  if (mailpitIds.length > 0) {
    await fetch(`${mailpitUrl}/api/v1/messages`, {
      method: "DELETE",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ IDs: mailpitIds }),
    });
  }
  vi.restoreAllMocks();
  for (const key of writtenKeys) await store.delete(key);
  // The fixture's rows (users, files, versions) go with their tenants, with triggers off as they were written: so
  // every table with a tenant_id is emptied by hand (no cascade runs), as password-reset.test.ts does.
  const ids = Object.values(tenants);
  const { rows } = await admin.query<{ name: string }>(
    `SELECT c.relname::text AS name FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
       JOIN pg_attribute a ON a.attrelid = c.oid
      WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p') AND NOT c.relispartition AND a.attname = 'tenant_id' AND NOT a.attisdropped`,
  );
  await admin.query("BEGIN");
  await admin.query("SET LOCAL session_replication_role = replica");
  for (const { name } of rows) await admin.query(`DELETE FROM public."${name}" WHERE tenant_id = ANY($1::uuid[])`, [ids]);
  await admin.query("DELETE FROM public.tenants WHERE id = ANY($1::uuid[])", [ids]);
  await admin.query("COMMIT");
  await admin.end();
});

describe("each template reaches Mailpit (D20)", () => {
  it("invitation, in the tenant's locale and with its logo and color", async () => {
    const { to, messages } = await deliver({
      template: "invitation",
      tenantId: tenants.branded,
      data: { acceptUrl: "http://it-branded.localhost:3000/invite/abc", inviterName: "Elena" },
    });
    expect(messages).toHaveLength(1);
    const [m] = messages;
    expect(m.Subject).toBe("Mailpit Branded te invitó a ScaliaHR");
    expect(m.From.Address).toBe("no-reply@scaliahr.localhost");
    expect(m.To.map((r) => r.Address)).toEqual([to]);
    // PR 7e-2b (D18): the published light logo's copy, inline under its Content-ID, and the published color.
    expect(m.HTML.match(/<img[^>]*>/g)).toEqual([
      '<img alt="Mailpit Branded" height="40" src="cid:logo@scaliahr" ' +
        'style="display:block;outline:none;border:0;text-decoration:none;height:auto;max-width:100%;width:150px" width="150"/>',
    ]);
    expect(m.Inline.map(({ FileName, ContentType, ContentID, Size, Checksums }) => ({ FileName, ContentType, ContentID, Size, sha256: Checksums.SHA256 }))).toEqual([
      { FileName: "logo.png", ContentType: "image/png", ContentID: "logo@scaliahr", Size: brandedCopy.byteLength, sha256: sha256Hex(brandedCopy) },
    ]);
    expect(m.Attachments).toEqual([]);
    const part = await fetch(`${mailpitUrl}/api/v1/message/${m.ID}/part/${m.Inline[0]!.PartID}`);
    expect(Buffer.from(await part.arrayBuffer()).equals(brandedCopy)).toBe(true);
    expect(nameColorIn(m.HTML, "Mailpit Branded")).toBeNull();
    expect(m.Text).not.toContain("cid:");
    expect(m.HTML).toContain("background-color:#0f766e");
    expect(omittedFor(tenants.branded)).toEqual([]);
    expect(m.HTML).toContain('href="http://it-branded.localhost:3000/invite/abc"');
    expect(m.Text).toContain("Elena te invitó a unirte a Mailpit Branded en ScaliaHR.");
  });

  // The reset email is never queued with its link (D68, PR 6d-2): the job names the account, and
  // password-reset.test.ts covers that path through Auth to Mailpit.
  it("locked account notice, with the ScaliaHR brand when the tenant has none", async () => {
    const { messages } = await deliver({
      template: "account_locked",
      tenantId: tenants.plain,
      data: { lockedForMinutes: 15 },
    });
    expect(messages).toHaveLength(1);
    expect(messages[0].Subject).toBe("Your Mailpit Plain account was locked");
    expect(messages[0].HTML).toContain("#4F46E5");
    // PR 7e-2b: without a published version, Scalia's color; the company.branding row put back is ignored.
    expect(nameColorIn(messages[0].HTML, "Mailpit Plain")).toBe("#4F46E5");
    expect(messages[0].HTML).not.toMatch(/#0f766e/i);
    expect(messages[0].HTML).not.toContain("cdn.example.test");
    expect(messages[0].Inline).toEqual([]);
    expect(messages[0].Text).toContain("You can try again in 15 minutes");
  });

  it("the Owners' notice of a temporary password, with no link (D68, PR 6e-1)", async () => {
    const { messages } = await deliver({
      template: "account_password_reset_notice",
      tenantId: tenants.plain,
      locale: "es",
      data: { event: "temporary_password_set", personName: "Rosa Pérez", employeeId: "EMP-030", actorName: "Ana Torres" },
    });
    expect(messages).toHaveLength(1);
    expect(messages[0].Subject).toBe("Se creó una contraseña temporal en Mailpit Plain");
    expect(messages[0].Text).toContain("Ana Torres creó una contraseña temporal para Rosa Pérez (número de empleado EMP-030)");
    expect(messages[0].HTML).not.toMatch(/<a\s/);
  });

  it("the person's notice of an MFA reset, with no link and nothing of the factors (D68, PR 6e-3)", async () => {
    const { messages } = await deliver({ template: "account_mfa_reset", tenantId: tenants.plain, locale: "es", data: {} });
    expect(messages).toHaveLength(1);
    expect(messages[0].Subject).toBe("Se restableció tu verificación en dos pasos en Mailpit Plain");
    expect(messages[0].Text).toContain("Si no pediste este cambio, avisa de inmediato a Recursos Humanos.");
    expect(messages[0].HTML).not.toMatch(/<a\s/);
  });

  it("generic notification, with the job's locale over the tenant's", async () => {
    const { messages } = await deliver({
      template: "notification",
      tenantId: tenants.plain,
      locale: "es",
      data: { title: "Tu solicitud fue aprobada", body: "Ya puedes verla.", actionUrl: `${APP}/requests/9` },
    });
    expect(messages).toHaveLength(1);
    expect(messages[0].Subject).toBe("Tu solicitud fue aprobada");
    expect(messages[0].Text).toContain("Ver en ScaliaHR");
  });
});

describe("the published brand in every email (D18, PR 7e-2b)", () => {
  const invite = (tenantId: string) => ({
    template: "invitation" as const,
    tenantId,
    data: { acceptUrl: `http://it-${tenantId.slice(0, 8)}.localhost:3000/invite/abc`, inviterName: "Elena" },
  });

  it("without a primary color, the published preset's accent (editorial: #9b1c31)", async () => {
    const { messages } = await deliver(invite(tenants.preset));
    expect(messages).toHaveLength(1);
    expect(messages[0].HTML).toContain("background-color:#9b1c31");
    expect(nameColorIn(messages[0].HTML, "Mailpit Preset")).toBe("#9b1c31");
    expect(messages[0].Inline).toEqual([]);
  });

  it("the company name keeps a published color: it reaches 3:1 on white (20 px, bold), measured", async () => {
    // theme_primary_ok publishes only a color with 3:1 on each surface of its preset, all of them no lighter than
    // white: a published color always reaches it here. The gray of the text (a color below it) is the unit tests'.
    for (const [tenant, color] of [["darkOnly", "#0f766e"], ["preset", "#9b1c31"]] as const) {
      const { messages } = await deliver(invite(tenants[tenant]));
      const nameColor = nameColorIn(messages[0]!.HTML, tenant === "preset" ? "Mailpit Preset" : "Mailpit Dark");
      expect(nameColor).toBe(color);
      expect(contrastRatio(nameColor!, "#FFFFFF")).toBeGreaterThanOrEqual(textContrastMinimum(NAME_TEXT));
      expect(textContrastMinimum(NAME_TEXT)).toBe(3);
    }
  });

  it("a draft is not the brand: without a published version, Scalia's color and the name in text", async () => {
    const { messages } = await deliver(invite(tenants.draftOnly));
    expect(nameColorIn(messages[0]!.HTML, "Mailpit Draft")).toBe("#4F46E5");
    expect(messages[0]!.HTML).not.toContain("#0f766e");
    expect(messages[0]!.Inline).toEqual([]);
    expect(omittedFor(tenants.draftOnly)).toEqual([]);
  });

  it("only a dark logo: the company name in text, no image and no code in the log", async () => {
    const { messages } = await deliver(invite(tenants.darkOnly));
    expect(messages[0]!.HTML).not.toContain("<img");
    expect(messages[0]!.Inline).toEqual([]);
    expect(nameColorIn(messages[0]!.HTML, "Mailpit Dark")).toBe("#0f766e");
    expect(messages[0]!.Text).toMatch(/^Mailpit Dark\r?\n/);
    expect(omittedFor(tenants.darkOnly)).toEqual([]);
  });

  it.each([
    // The name's color: the published primary, or the accent of the preset (clean) when there is none.
    ["a light logo uploaded before 7e-2b (no copy)", "noCopy", "no_copy", "#0f766e"],
    ["a copy whose object is gone", "missing", "missing", "#4f46e5"],
    ["a copy whose bytes are not its row's", "mismatch", "mismatch", "#4f46e5"],
  ] as const)("%s: the name in text, and email.logo_omitted %s in the log", async (_label, tenant, reason, color) => {
    const { messages } = await deliver(invite(tenants[tenant]));
    expect(messages).toHaveLength(1);
    expect(messages[0]!.HTML).not.toContain("<img");
    expect(messages[0]!.Inline).toEqual([]);
    expect(nameColorIn(messages[0]!.HTML, `Mailpit ${tenant === "noCopy" ? "NoCopy" : tenant[0]!.toUpperCase() + tenant.slice(1)}`)).toBe(color);
    expect(omittedFor(tenants[tenant])).toEqual([{ reason }]);
    // The log never carries the key.
    expect(logged.filter((line) => line.includes("email.logo_omitted")).join("\n")).not.toContain(tenants[tenant] + "/");
  });

  describe("a storage that does not answer, or fails: one attempt, then the name in text", () => {
    let requests = 0;
    let answer: "hang" | "503" = "hang";
    let server: http.Server;
    let url: string;
    const sockets = new Set<net.Socket>();

    beforeAll(async () => {
      server = http.createServer((req, res) => {
        requests += 1;
        if (answer === "503") res.writeHead(503).end();
        // "hang": no answer at all.
      });
      server.on("connection", (socket) => {
        sockets.add(socket);
        socket.on("close", () => sockets.delete(socket));
      });
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      url = `http://127.0.0.1:${(server.address() as net.AddressInfo).port}/storage/v1/s3`;
    });

    afterAll(async () => {
      for (const socket of sockets) socket.destroy();
      await new Promise((resolve) => server.close(resolve));
    });

    /** One email through deliverEmail, with the worker's lookup on a store at `url` (retries 0, as handlers.ts). */
    async function sendBranded(): Promise<{ elapsed: number; messages: MailpitMessage[] }> {
      const transport = createSmtpTransport({ host: "127.0.0.1", port: smtpPort });
      const to = `it-${randomUUID()}@example.test`;
      try {
        const started = Date.now();
        const outcome = await deliverEmail(
          { ...invite(tenants.branded), to },
          {
            branding: brandingFromDb(worker, createObjectStore({ ...storageConfig, url }, { retries: 0 })),
            transport,
            from: "no-reply@scaliahr.localhost",
            appBaseUrl: APP,
          },
        );
        const elapsed = Date.now() - started;
        expect(outcome).toBe("sent");
        return { elapsed, messages: await received(to) };
      } finally {
        await transport.close();
      }
    }

    it(`no answer: the email leaves after ${EMAIL_LOGO_TIMEOUT_MS} ms, with the name in text and email.logo_omitted unavailable`, async () => {
      answer = "hang";
      requests = 0;
      const { elapsed, messages } = await sendBranded();
      expect(EMAIL_LOGO_TIMEOUT_MS).toBe(3_000);
      expect(elapsed).toBeGreaterThanOrEqual(2_900);
      expect(elapsed).toBeLessThan(6_000);
      expect(requests).toBe(1);
      expect(messages).toHaveLength(1);
      expect(messages[0]!.HTML).not.toContain("<img");
      expect(messages[0]!.Inline).toEqual([]);
      expect(nameColorIn(messages[0]!.HTML, "Mailpit Branded")).toBe("#0f766e");
      expect(omittedFor(tenants.branded)).toEqual([
        { reason: "unavailable", error: { name: "StorageError", message: "storage: request_failed: TimeoutError", code: "request_failed" } },
      ]);
    });

    it("a 503: a single request (no retry), and the email leaves with the name in text", async () => {
      answer = "503";
      requests = 0;
      const { elapsed, messages } = await sendBranded();
      expect(requests).toBe(1);
      expect(elapsed).toBeLessThan(2_000);
      expect(messages[0]!.Inline).toEqual([]);
      expect(nameColorIn(messages[0]!.HTML, "Mailpit Branded")).toBe("#0f766e");
      expect(omittedFor(tenants.branded)).toEqual([{ reason: "unavailable", error: { name: "StorageError", message: "storage: request_failed (503)", code: "request_failed" } }]);
    });
  });
});

describe("the SMTP adapter's own contract (D20)", () => {
  // The worker sends no optional headers and does not use send()'s result, so
  // these call the adapter directly, against the same Mailpit.
  async function sendDirect(headers?: Record<string, string>) {
    const transport = createSmtpTransport({ host: "127.0.0.1", port: smtpPort });
    const to = `it-${randomUUID()}@example.test`;
    const email: OutgoingEmail = { from: "no-reply@scaliahr.localhost", to, subject: "Adapter contract", html: "<p>x</p>", text: "x" };
    try {
      const { messageId } = await transport.send(headers ? { ...email, headers } : email);
      const found = await messagesTo(to);
      mailpitIds.push(...found.map((m) => m.ID));
      expect(found).toHaveLength(1);
      return { messageId, header: await headersOf(found[0].ID) };
    } finally {
      await transport.close();
    }
  }

  it("send() returns a non-empty messageId, the Message-ID Mailpit received", async () => {
    const { messageId, header } = await sendDirect();
    expect(messageId.trim()).not.toBe("");
    expect(header("Message-ID")).toEqual([messageId]);
  });

  it("the optional headers reach Mailpit, and only when they are given", async () => {
    const marker = randomUUID();
    const withHeaders = await sendDirect({ "X-Scalia-Test": marker, "X-Scalia-Suite": "worker-integration" });
    expect(withHeaders.header("X-Scalia-Test")).toEqual([marker]);
    expect(withHeaders.header("X-Scalia-Suite")).toEqual(["worker-integration"]);
    const plain = await sendDirect();
    expect(plain.header("X-Scalia-Test")).toBeUndefined();
  });
});

describe("tenants that cannot receive email (D21)", () => {
  it.each([
    ["suspended", () => tenants.suspended],
    ["nonexistent", () => randomUUID()],
  ])("drops the email of a %s tenant without sending anything", async (_label, tenantId) => {
    const { messages } = await deliver({
      template: "account_locked",
      tenantId: tenantId(),
      data: { lockedForMinutes: 5 },
    });
    expect(messages).toEqual([]);
  });
});
