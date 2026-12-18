import { NotificationLinkSecret } from "@scaliahr/email/notification-links";
import { storageConfigFromEnv, type StorageConfig } from "@scaliahr/storage";
import { z } from "zod";

const EnvSchema = z.object({
  WORKER_DATABASE_URL: z
    .string()
    .regex(/^postgres(ql)?:\/\/[^\s]+$/, "must be a postgres:// connection URL"),
  // SMTP adapter (D20): Mailpit of Supabase local. Resend replaces it in Phase 23.
  SMTP_HOST: z.string().trim().min(1),
  SMTP_PORT: z.coerce.number().int().min(1).max(65535),
  EMAIL_FROM: z.email(),
  // Origin of the web app: links in emails must stay on it or its tenant subdomains.
  APP_BASE_URL: z.url({ protocol: /^https?$/ }),
  // D59 (PR 4): signs the unsubscribe links of non-critical notices; the web checks them with the same key.
  NOTIFICATION_LINK_SECRET: NotificationLinkSecret,
  // Where per-tenant exports are written (D23): a volume locally, storage in Phase 23.
  BACKUP_DIR: z.string().startsWith("/", "must be an absolute path"),
  // D68 (PR 6d-2): Auth, for «Olvidé mi contraseña»: its URL (Kong on the Supabase network) and the public anon
  // key, the one the browser already has. Never the service_role key.
  AUTH_URL: z.url({ protocol: /^https?$/ }),
  SUPABASE_ANON_KEY: z.string().trim().min(20).refine(isPublicKey, "must be the public anon key"),
});

// The anon key is a JWT whose role is "anon" (or a publishable key): a service_role or secret key is refused,
// so a wrong value in the environment cannot give the worker Auth's admin powers.
function isPublicKey(key: string): boolean {
  if (key.startsWith("sb_publishable_")) return true;
  const payload = key.split(".")[1];
  if (!payload) return false;
  try {
    const claims: unknown = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
    return typeof claims === "object" && claims !== null && (claims as { role?: unknown }).role === "anon";
  } catch {
    return false;
  }
}

export interface WorkerConfig {
  databaseUrl: string;
  email: {
    smtp: { host: string; port: number };
    from: string;
    appBaseUrl: string;
    linkSecret: string;
  };
  backupDir: string;
  auth: { url: string; anonKey: string };
  /** D75 (PR 7a): Supabase Storage's S3 endpoint and keys, for storage.sweep. */
  storage: StorageConfig;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): WorkerConfig {
  const parsed = EnvSchema.safeParse(env);
  if (!parsed.success) {
    // Report which variable is wrong, never its value: the URL carries a password.
    const problems = parsed.error.issues
      .map((issue) => `${issue.path.join(".")}: ${issue.message}`)
      .join("; ");
    throw new Error(`Invalid worker environment: ${problems}`);
  }
  const { data } = parsed;
  return {
    databaseUrl: data.WORKER_DATABASE_URL,
    email: {
      smtp: { host: data.SMTP_HOST, port: data.SMTP_PORT },
      from: data.EMAIL_FROM,
      appBaseUrl: data.APP_BASE_URL,
      linkSecret: data.NOTIFICATION_LINK_SECRET,
    },
    backupDir: data.BACKUP_DIR,
    auth: { url: data.AUTH_URL, anonKey: data.SUPABASE_ANON_KEY },
    // STORAGE_S3_URL, STORAGE_S3_REGION, STORAGE_S3_ACCESS_KEY_ID and STORAGE_S3_SECRET_ACCESS_KEY; an error names them.
    storage: storageConfigFromEnv(env),
  };
}
