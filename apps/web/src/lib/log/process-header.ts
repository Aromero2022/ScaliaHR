// D64 (Phase 11, PR 3c): which web process (D36) answered, for the CI's
// two-process test only. The header exists only when the test variable
// SCALIA_TEST_WEB_PROCESS_HEADER is "1" and APP_BASE_URL is local: no
// production configuration sets it (__tests__/headers/web-process-header.test.ts).
// runtime/cluster.cjs sets WEB_PROCESS_ID in each process.

export const WEB_PROCESS_HEADER = "x-scalia-web-process";

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1"]);

type Env = Partial<Record<"SCALIA_TEST_WEB_PROCESS_HEADER" | "WEB_PROCESS_ID" | "APP_BASE_URL", string>>;

function isLocal(url: string | undefined): boolean {
  if (!url) return false;
  try {
    const { hostname } = new URL(url);
    return LOCAL_HOSTS.has(hostname) || hostname.endsWith(".localhost");
  } catch {
    return false;
  }
}

/** The process id to put in WEB_PROCESS_HEADER, or null for no header. */
export function webProcessHeader(env: Env = process.env as Env): string | null {
  if (env.SCALIA_TEST_WEB_PROCESS_HEADER !== "1" || !isLocal(env.APP_BASE_URL)) return null;
  const id = env.WEB_PROCESS_ID ?? "";
  return /^[1-9][0-9]{0,9}$/.test(id) ? id : null;
}
