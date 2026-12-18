import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";

const url = "postgresql://worker_app:secret@db:5432/postgres";
// JWTs signed with the demo secret of Supabase local; only the role claim matters here.
const jwt = (role: string) =>
  `eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.${Buffer.from(JSON.stringify({ iss: "supabase-demo", role })).toString("base64url")}.sig`;
const ANON_KEY = jwt("anon");
// D75 (PR 7a): generated at run time, like Supabase local's S3 keys (read from `supabase status`).
const S3_KEY_ID = randomBytes(16).toString("hex");
const S3_SECRET = randomBytes(32).toString("hex");
const env = {
  WORKER_DATABASE_URL: url,
  SMTP_HOST: "mailpit",
  SMTP_PORT: "1025",
  EMAIL_FROM: "no-reply@scaliahr.localhost",
  APP_BASE_URL: "http://localhost:3000",
  BACKUP_DIR: "/backups",
  NOTIFICATION_LINK_SECRET: "test-link-secret-0000000000000000000000000000000",
  AUTH_URL: "http://kong:8000",
  SUPABASE_ANON_KEY: ANON_KEY,
  STORAGE_S3_URL: "http://kong:8000/storage/v1/s3",
  STORAGE_S3_REGION: "local",
  STORAGE_S3_ACCESS_KEY_ID: S3_KEY_ID,
  STORAGE_S3_SECRET_ACCESS_KEY: S3_SECRET,
};

describe("loadConfig", () => {
  it("accepts a postgres connection URL and the email settings", () => {
    expect(loadConfig(env)).toEqual({
      databaseUrl: url,
      email: {
        smtp: { host: "mailpit", port: 1025 },
        from: "no-reply@scaliahr.localhost",
        appBaseUrl: "http://localhost:3000",
        linkSecret: "test-link-secret-0000000000000000000000000000000",
      },
      backupDir: "/backups",
      auth: { url: "http://kong:8000", anonKey: ANON_KEY },
      storage: { url: "http://kong:8000/storage/v1/s3", region: "local", accessKeyId: S3_KEY_ID, secretAccessKey: S3_SECRET },
    });
  });

  it("accepts a publishable key as the anon key", () => {
    const publishable = `sb_publishable_${randomBytes(16).toString("hex")}`;
    expect(loadConfig({ ...env, SUPABASE_ANON_KEY: publishable }).auth.anonKey).toBe(publishable);
  });

  it.each(Object.keys(env))("rejects a missing %s", (name) => {
    const partial: Record<string, string> = { ...env };
    delete partial[name];
    expect(() => loadConfig(partial)).toThrow(new RegExp(name));
  });

  it.each([
    ["SMTP_PORT", "smtp"],
    ["EMAIL_FROM", "not-an-address"],
    ["APP_BASE_URL", "javascript:alert(1)"],
    ["BACKUP_DIR", "backups"],
    ["NOTIFICATION_LINK_SECRET", "too-short"],
    ["NOTIFICATION_LINK_SECRET", "not base64url but long enough to pass a length check!!"],
    ["AUTH_URL", "kong:8000"],
    ["AUTH_URL", "ftp://kong:8000"],
    // D68 (PR 6d-2): never the service_role key, a secret key or something that is not a key.
    ["SUPABASE_ANON_KEY", jwt("service_role")],
    ["SUPABASE_ANON_KEY", jwt("authenticated")],
    ["SUPABASE_ANON_KEY", `sb_secret_${randomBytes(16).toString("hex")}`],
    ["SUPABASE_ANON_KEY", "not-a-jwt-but-long-enough-0000"],
    ["SUPABASE_ANON_KEY", `${Buffer.from('{"alg":"HS256"}').toString("base64url")}.${Buffer.from("not-json").toString("base64url")}.sig-long-enough`],
    // D75 (PR 7a): Storage's S3 endpoint and keys.
    ["STORAGE_S3_URL", "kong:8000/storage/v1/s3"],
    ["STORAGE_S3_URL", "ftp://kong:8000/storage/v1/s3"],
    ["STORAGE_S3_REGION", ""],
    ["STORAGE_S3_ACCESS_KEY_ID", "short"],
    ["STORAGE_S3_SECRET_ACCESS_KEY", "short"],
  ])("rejects an invalid %s", (name, value) => {
    expect(() => loadConfig({ ...env, [name]: value })).toThrow(new RegExp(name));
  });

  it("rejects a URL that is not postgres:// and never echoes its value", () => {
    const bad = "https://worker_app:s3cr3t-value@example.com/db";
    let message = "";
    try {
      loadConfig({ ...env, WORKER_DATABASE_URL: bad });
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toMatch(/WORKER_DATABASE_URL/);
    expect(message).not.toContain("s3cr3t-value");
  });

  it("never echoes a refused anon key", () => {
    const key = jwt("service_role");
    let message = "";
    try {
      loadConfig({ ...env, SUPABASE_ANON_KEY: key });
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toMatch(/SUPABASE_ANON_KEY: must be the public anon key/);
    expect(message).not.toContain(key);
  });

  it("never echoes a refused storage key", () => {
    const secret = randomBytes(8).toString("hex");
    let message = "";
    try {
      loadConfig({ ...env, STORAGE_S3_SECRET_ACCESS_KEY: secret });
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toMatch(/STORAGE_S3_SECRET_ACCESS_KEY/);
    expect(message).not.toContain(secret);
  });
});
