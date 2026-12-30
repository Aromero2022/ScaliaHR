import { afterAll, describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { gunzipSync } from "node:zlib";
import { exportTenant, TenantExportJob, type SqlRunner } from "../src/backup.js";

const tenantId = "a0000000-0000-0000-0000-000000000001";
const dir = mkdtempSync(path.join(tmpdir(), "export-unit-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

/** A store that holds the given bytes by key. */
function fakeStore(objects: Record<string, Uint8Array> = {}) {
  return {
    async getBytes(key: string) {
      const bytes = objects[key];
      return bytes ? Uint8Array.from(bytes) : null;
    },
  };
}

/** Answers the three queries exportTenant makes, from fixed rows. */
function fakeDb(rows: Record<string, string[]>, failOn?: string): SqlRunner {
  return {
    async executeSql(text, values = []) {
      if (text.includes("tenant_backup_tables")) return { rows: Object.keys(rows).map((table_name) => ({ table_name })) };
      if (text.includes("backup_schema_version")) return { rows: [{ version: "20261104050000" }] };
      const table = text.includes("'tenants'") ? "tenants" : String(values[1]);
      if (table === failOn) throw new Error("connection lost");
      return { rows: (rows[table] ?? []).map((r) => ({ r })) };
    },
  };
}

describe("exportTenant (D23)", () => {
  it("writes manifest, rows exactly as printed by Postgres, and a trailer that checks them", async () => {
    const rows = {
      tenants: [`{"id": "${tenantId}", "name": "Acme"}`],
      users: ['{"id": "u1", "salary": 12345678901234567890.12}', '{"id": "u2"}'],
      audit_logs: [],
    };
    const result = await exportTenant(fakeDb(rows), fakeStore(), tenantId, dir, new Date("2026-11-04T10:00:00Z"));
    expect(result.rows).toBe(3);
    expect(result.files).toBe(0);
    expect(result.counts).toEqual({ tenants: 1, users: 2, audit_logs: 0 });
    expect(result.path).toBe(path.join(dir, "tenants", tenantId, "2026-11-04T10-00-00-000Z.export.gz"));

    const lines = gunzipSync(readFileSync(result.path)).toString("utf-8").trimEnd().split("\n");
    const manifest = JSON.parse(lines[0].split("\t")[1]);
    expect(manifest).toEqual({
      format: "scaliahr.tenant-export",
      version: 2,
      tenantId,
      schemaVersion: "20261104050000",
      createdAt: "2026-11-04T10:00:00.000Z",
      tables: ["tenants", "users", "audit_logs"],
    });
    const body = lines.slice(1, -1);
    expect(body).toEqual([`tenants\t${rows.tenants[0]}`, `users\t${rows.users[0]}`, `users\t${rows.users[1]}`]);
    const end = JSON.parse(lines.at(-1)!.split("\t")[1]);
    const sha = createHash("sha256").update(body.map((l) => `${l}\n`).join("")).digest("hex");
    expect(end).toEqual({ counts: result.counts, rows: 3, sha256: sha, files: 0 });
  });

  describe("stored files (D75, PR 7a)", () => {
    const bytes = Uint8Array.from([137, 80, 78, 71, 1, 2, 3]);
    const hash = createHash("sha256").update(bytes).digest("hex");
    const fileRow = (id: string, purgedAt: string | null, sha = hash) =>
      JSON.stringify({ id, key: `${tenantId}/logo/${id}.png`, sha256: sha, byte_size: bytes.byteLength, purged_at: purgedAt });
    const live = "b0000000-0000-4000-8000-000000000001";
    const purged = "b0000000-0000-4000-8000-000000000002";

    it("writes each live file once, after the rows, with its row's key, SHA-256 and size", async () => {
      const rows = { tenants: [`{"id": "${tenantId}"}`], stored_files: [fileRow(live, null), fileRow(purged, "2026-11-01T00:00:00Z")] };
      const store = fakeStore({ [`${tenantId}/logo/${live}.png`]: bytes });
      const result = await exportTenant(fakeDb(rows), store, tenantId, dir, new Date("2026-11-04T11:00:00Z"));
      expect(result.files).toBe(1);
      const lines = gunzipSync(readFileSync(result.path)).toString("utf-8").trimEnd().split("\n");
      const fileLines = lines.filter((l) => l.startsWith("#file\t"));
      expect(fileLines).toEqual([
        `#file\t${JSON.stringify({ key: `${tenantId}/logo/${live}.png`, sha256: hash, size: bytes.byteLength })}\t${Buffer.from(bytes).toString("base64")}`,
      ]);
      expect(lines.indexOf(fileLines[0]!)).toBe(lines.length - 2);
      // The row hash covers the rows only; the rows carry each file's SHA-256.
      const sha = createHash("sha256").update(lines.slice(1, 4).map((l) => `${l}\n`).join("")).digest("hex");
      expect(JSON.parse(lines.at(-1)!.split("\t")[1]!)).toMatchObject({ rows: 3, sha256: sha, files: 1 });
    });

    it("fails, leaving no file behind, when a live file's bytes are missing or differ from its row", async () => {
      for (const [store, message] of [
        [fakeStore(), /is missing from storage/],
        [fakeStore({ [`${tenantId}/logo/${live}.png`]: Uint8Array.from([1, 2, 3]) }), /does not match its size and SHA-256/],
      ] as const) {
        const out = mkdtempSync(path.join(tmpdir(), "export-file-"));
        try {
          const rows = { tenants: [`{"id": "${tenantId}"}`], stored_files: [fileRow(live, null)] };
          const failed = exportTenant(fakeDb(rows), store, tenantId, out);
          await expect(failed).rejects.toThrow(message);
          await expect(failed).rejects.toMatchObject({ name: "JobError", code: "export.failed" });
          expect(readdirSync(path.join(out, "tenants", tenantId))).toEqual([]);
        } finally {
          rmSync(out, { recursive: true, force: true });
        }
      }
    });
  });

  it("refuses a tenant that does not exist", async () => {
    const failed = exportTenant(fakeDb({ tenants: [] }), fakeStore(), tenantId, dir);
    await expect(failed).rejects.toThrow(/does not exist/);
    await expect(failed).rejects.toMatchObject({ name: "JobError", code: "export.failed" });
  });

  it("leaves no partial file behind when a query fails midway", async () => {
    const out = mkdtempSync(path.join(tmpdir(), "export-fail-"));
    try {
      const db = fakeDb({ tenants: ['{"id": "t"}'], users: ['{"id": "u"}'] }, "users");
      await expect(exportTenant(db, fakeStore(), tenantId, out)).rejects.toThrow(/connection lost/);
      expect(readdirSync(path.join(out, "tenants", tenantId))).toEqual([]);
    } finally {
      rmSync(out, { recursive: true, force: true });
    }
  });

  it("accepts only a tenant id as job data", () => {
    expect(TenantExportJob.safeParse({ tenantId }).success).toBe(true);
    expect(TenantExportJob.safeParse({ tenantId: "acme" }).success).toBe(false);
    expect(TenantExportJob.safeParse({ tenantId, path: "/etc" }).success).toBe(false);
  });
});
