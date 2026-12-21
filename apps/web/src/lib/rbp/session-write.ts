// D63, Phase 11: what the RBP writes of «Gestionar roles» (roles.ts) and
// «Gestionar grupos» (groups.ts) share. Both run through prisma_app with the
// session's claims (asSession), take the same per-tenant lock and write their
// audit entries with write_audit_log() in the write's own transaction.
import "server-only";
import { isIP } from "node:net";
import { headers } from "next/headers";
import { Prisma } from "@/lib/db/tenant-client";
import type { SessionScope } from "@/lib/workflows/engine";

export type Tx = Prisma.TransactionClient;

/** The request's client address (when it is one) and user agent, as write_audit_log() records them. */
export async function auditContext(): Promise<{ ip: string | null; userAgent: string | null }> {
  const h = await headers();
  const first = h.get("x-forwarded-for")?.split(",")[0]?.trim() ?? "";
  return { ip: isIP(first) ? first : null, userAgent: h.get("user-agent")?.slice(0, 1000) ?? null };
}

/** The per-tenant lock of RBP writes (6301, the key safeguard 3 takes too): one RBP write per tenant at a time. */
export async function lockTenant(tx: Tx, scope: SessionScope): Promise<void> {
  await tx.$queryRaw`SELECT pg_advisory_xact_lock(6301, hashtext(${scope.tenantId}::uuid::text))::text AS locked`;
}

/** The SQLSTATE of a raw query's error (P2010), or null. */
/**
 * The database's error text, or "": a raw query's (P2010's meta.message), or
 * the COMMIT's (a deferred check, which the engine reports as an unknown
 * request error carrying the database's message).
 *
 * PR 7e-1: a known request error without meta.message (another code than
 * P2010, such as an interactive transaction's) gives its own message, so a
 * guard's code it carries is still recognized instead of reading as "".
 */
export function errorText(error: unknown): string {
  if (error instanceof Prisma.PrismaClientUnknownRequestError) return error.message;
  if (!(error instanceof Prisma.PrismaClientKnownRequestError)) return "";
  const meta = error.meta as { message?: unknown } | undefined;
  return typeof meta?.message === "string" ? meta.message : error.message;
}

export function sqlState(error: unknown): string | null {
  if (!(error instanceof Prisma.PrismaClientKnownRequestError) || error.code !== "P2010") return null;
  const code = (error.meta as { code?: unknown } | undefined)?.code;
  return typeof code === "string" ? code : null;
}
