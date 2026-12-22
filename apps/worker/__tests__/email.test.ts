import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import type { EmailTransport, OutgoingEmail } from "@scaliahr/email";
import { StorageError } from "@scaliahr/storage";
import type { PgBoss } from "pg-boss";
import { brandingFromDb, deliverEmail, type EmailDeps, type LogoFiles } from "../src/email.js";

const tenantId = "a0000000-0000-0000-0000-000000000001";

function deps(branding: EmailDeps["branding"]) {
  const sent: OutgoingEmail[] = [];
  const transport: EmailTransport = {
    send: vi.fn(async (email: OutgoingEmail) => {
      sent.push(email);
      return { messageId: "m1" };
    }),
    close: vi.fn(async () => {}),
  };
  return { sent, deps: { branding, transport, from: "no-reply@scaliahr.localhost", appBaseUrl: "http://localhost:3000" } };
}

const invitation = {
  template: "invitation",
  tenantId,
  to: "ana@acme.test",
  data: { acceptUrl: "http://acme-corp.localhost:3000/invite/t" },
};

describe("deliverEmail", () => {
  it("renders with the tenant's branding and sends through the transport", async () => {
    const { sent, deps: d } = deps(async () => ({ tenantName: "Acme Corp", primaryColor: "#0F766E", locale: "en" }));
    await expect(deliverEmail(invitation, d)).resolves.toBe("sent");
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ from: "no-reply@scaliahr.localhost", to: "ana@acme.test", subject: "Acme Corp invited you to ScaliaHR" });
    expect(sent[0].html).toContain("#0F766E");
  });

  it("drops the email when the tenant does not exist or is suspended", async () => {
    const { sent, deps: d } = deps(async () => null);
    await expect(deliverEmail(invitation, d)).resolves.toBe("dropped");
    expect(sent).toEqual([]);
  });

  it("rejects an invalid job before looking up the tenant", async () => {
    const branding = vi.fn(async () => ({ tenantName: "Acme Corp" }));
    const { sent, deps: d } = deps(branding);
    await expect(deliverEmail({ ...invitation, to: "not-an-email" }, d)).rejects.toThrow();
    expect(branding).not.toHaveBeenCalled();
    expect(sent).toEqual([]);
  });

  it("refuses a link outside the app origin", async () => {
    const { sent, deps: d } = deps(async () => ({ tenantName: "Acme Corp" }));
    const evil = { ...invitation, data: { acceptUrl: "https://evil.example/invite" } };
    await expect(deliverEmail(evil, d)).rejects.toThrow(/outside the app origin/);
    expect(sent).toEqual([]);
  });

  it("refuses a job that carries a reset link: no email.send job does (D68, PR 6d-2)", async () => {
    const branding = vi.fn(async () => ({ tenantName: "Acme Corp" }));
    const { sent, deps: d } = deps(branding);
    const withLink = { template: "password_reset", tenantId, to: "ana@acme.test", data: { resetUrl: "http://localhost:3000/reset/t" } };
    await expect(deliverEmail(withLink, d)).rejects.toThrow();
    expect(branding).not.toHaveBeenCalled();
    expect(sent).toEqual([]);
  });

  it("fails a password reset request when the worker lacks the reset dependencies", async () => {
    const { sent, deps: d } = deps(async () => ({ tenantName: "Acme Corp" }));
    const request = {
      template: "password_reset_request",
      tenantId,
      userId: "e0000000-0000-0000-0000-000000000001",
      requestId: "req-1",
      requestedAt: new Date().toISOString(),
    };
    await expect(deliverEmail(request, d)).rejects.toThrow(/reset dependencies/);
    expect(sent).toEqual([]);
  });
});

describe("brandingFromDb: the logo's copy (D18, PR 7e-2b)", () => {
  const copy = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);
  const key = `${tenantId}/email_logo/b0000000-0000-0000-0000-000000000002.png`;
  const row = {
    tenant_name: "Acme Corp",
    primary_color: "#0f766e",
    locale: "es",
    has_light_logo: true,
    logo_key: key,
    logo_byte_size: copy.byteLength,
    logo_width: 300,
    logo_height: 80,
    logo_sha256: createHash("sha256").update(copy).digest("hex"),
  };
  function boss(rows: unknown[]) {
    const executeSql = vi.fn(async () => ({ rows }));
    return { executeSql, boss: { getDb: () => ({ executeSql }) } as unknown as PgBoss };
  }

  it("reads email_branding and email_logo in one statement, and the copy once, with the timeout's signal", async () => {
    const { boss: b, executeSql } = boss([row]);
    const getBytes = vi.fn<LogoFiles["getBytes"]>(async () => Uint8Array.from(copy));
    const branding = await brandingFromDb(b, { getBytes })(tenantId);
    expect(executeSql).toHaveBeenCalledTimes(1);
    expect(executeSql.mock.calls[0]).toEqual([expect.stringMatching(/public\.email_branding\(\$1\)[\s\S]*public\.email_logo\(\$1\)/), [tenantId]]);
    expect(getBytes).toHaveBeenCalledTimes(1);
    expect(getBytes.mock.calls[0]![0]).toBe(key);
    expect(getBytes.mock.calls[0]![1]).toBeInstanceOf(AbortSignal);
    expect(branding).toEqual({ tenantName: "Acme Corp", primaryColor: "#0f766e", locale: "es", logo: { png: copy, width: 300, height: 80 } });
  });

  it("a push reads no logo (logo: false)", async () => {
    const getBytes = vi.fn(async () => Uint8Array.from(copy));
    const branding = await brandingFromDb(boss([row]).boss, { getBytes })(tenantId, { logo: false });
    expect(getBytes).not.toHaveBeenCalled();
    expect(branding?.logo).toBeNull();
  });

  it("a key of another tenant or purpose is a mismatch, and is never read", async () => {
    for (const other of [
      `b0000000-0000-0000-0000-000000000009/email_logo/b0000000-0000-0000-0000-000000000002.png`,
      `${tenantId}/logo/b0000000-0000-0000-0000-000000000002.png`,
      "not a key",
    ]) {
      const getBytes = vi.fn(async () => Uint8Array.from(copy));
      const branding = await brandingFromDb(boss([{ ...row, logo_key: other }]).boss, { getBytes })(tenantId);
      expect(getBytes).not.toHaveBeenCalled();
      expect(branding?.logo).toBeNull();
    }
  });

  it("a failure that is not the storage's propagates; the storage's own leaves the name in text", async () => {
    await expect(
      brandingFromDb(boss([row]).boss, { getBytes: async () => Promise.reject(new TypeError("a bug")) })(tenantId),
    ).rejects.toThrow("a bug");
    const branding = await brandingFromDb(boss([row]).boss, {
      getBytes: async () => Promise.reject(new StorageError("request_failed", 503)),
    })(tenantId);
    expect(branding?.logo).toBeNull();
    expect(branding?.tenantName).toBe("Acme Corp");
  });

  it("a query that fails throws, as before; no tenant row is null", async () => {
    const failing = { getDb: () => ({ executeSql: async () => Promise.reject(new Error("db down")) }) } as unknown as PgBoss;
    await expect(brandingFromDb(failing, { getBytes: vi.fn() })(tenantId)).rejects.toThrow("db down");
    await expect(brandingFromDb(boss([]).boss, { getBytes: vi.fn() })(tenantId)).resolves.toBeNull();
  });
});
