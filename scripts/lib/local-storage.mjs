// Storage access for the operator's backup and restore scripts (D75, Phase 11 PR 7a): the endpoint and keys come
// from STORAGE_S3_* (scripts/supabase-test-env.sh, or local_storage_env in scripts/lib/local-db-container.sh,
// exports them from `supabase status`), and only the local stack's endpoint is accepted, as with the database.
// @scaliahr/storage must be built first: npm run build -w @scaliahr/storage.
import { createHash } from "node:crypto";
import { createObjectStore, storageConfigFromEnv } from "@scaliahr/storage";

const LOCAL_HOSTS = new Set(["127.0.0.1", "localhost"]);

/** The storage endpoint from STORAGE_S3_*, refused unless it is the local stack's. */
export function localStorageConfig(env) {
  const config = storageConfigFromEnv(env);
  const { hostname } = new URL(config.url);
  if (!LOCAL_HOSTS.has(hostname)) {
    throw new Error(`refusing to use non-local storage (host "${hostname}")`);
  }
  return config;
}

export function localObjectStore(env = process.env) {
  return createObjectStore(localStorageConfig(env));
}

export const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
