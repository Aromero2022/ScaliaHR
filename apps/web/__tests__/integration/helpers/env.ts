const REQUIRED = [
  "SUPABASE_URL",
  "SUPABASE_ANON_KEY",
  "SUPABASE_SERVICE_ROLE_KEY",
  "SUPABASE_JWT_SECRET",
  "SUPABASE_TEST_DB_URL",
  // D75 (PR 7a): Storage's S3 endpoint and keys, from `supabase status` with storage-api running.
  "STORAGE_S3_URL",
  "STORAGE_S3_REGION",
  "STORAGE_S3_ACCESS_KEY_ID",
  "STORAGE_S3_SECRET_ACCESS_KEY",
] as const;

const LOCAL_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

export interface IntegrationEnv {
  supabaseUrl: string;
  anonKey: string;
  serviceKey: string;
  jwtSecret: string;
  dbUrl: string;
  prismaDbUrl: string;
  /** prisma_app, the role DATABASE_URL uses in the app (can() runs its functions, D47). */
  prismaAppDbUrl: string;
}

export function integrationEnv(): IntegrationEnv {
  const missing = REQUIRED.filter((name) => !process.env[name]);
  if (missing.length > 0) {
    const where = process.env.CI ? "CI" : "this environment";
    throw new Error(
      `Integration tests cannot run in ${where}: missing ${missing.join(", ")}. ` +
        "Start the local stack (supabase start) and run scripts/run-integration-tests.sh, " +
        "which exports them from `supabase status`.",
    );
  }

  // These suites write fixtures; refuse anything that is not the local stack.
  for (const name of ["SUPABASE_URL", "SUPABASE_TEST_DB_URL", "STORAGE_S3_URL"] as const) {
    const host = new URL(process.env[name]!).hostname;
    if (!LOCAL_HOSTS.has(host)) {
      throw new Error(`${name} must point to the local Supabase stack, got host "${host}"`);
    }
  }

  return {
    supabaseUrl: process.env.SUPABASE_URL!,
    anonKey: process.env.SUPABASE_ANON_KEY!,
    serviceKey: process.env.SUPABASE_SERVICE_ROLE_KEY!,
    jwtSecret: process.env.SUPABASE_JWT_SECRET!,
    dbUrl: process.env.SUPABASE_TEST_DB_URL!,
    prismaDbUrl: process.env.PRISMA_TEST_DB_URL ?? process.env.SUPABASE_TEST_DB_URL!,
    prismaAppDbUrl: requirePrismaAppUrl(),
  };
}

function requirePrismaAppUrl(): string {
  const url = process.env.PRISMA_APP_TEST_DB_URL;
  if (!url) throw new Error("PRISMA_APP_TEST_DB_URL is not set: source scripts/supabase-test-env.sh");
  return url;
}
