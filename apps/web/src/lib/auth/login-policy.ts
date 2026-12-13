// D68 (Phase 11 PR 6b-2, decision 7): the password policy of the verified
// session's own tenant, read through public.tenant_login_policy() as prisma_app
// (EXECUTE is prisma_app's only, D42's pattern). The tenant comes from
// users.auth_uid of the token's sub, set here from getClaims, never from a
// form; a suspended or absent tenant gets the platform's floor in the same shape.
// Read on every call, nothing cached across requests: a policy changed by the
// administrator (PR 6b-3) applies from the next request. What it returns stays
// on the server: pages render it, Server Actions answer only rule codes.
import "server-only";
import { z } from "zod";
import { prisma } from "@/lib/db/tenant-client";
import type { SessionClaims } from "@/lib/supabase/claims";
import type { PasswordPolicy } from "./password-policy";

// tenant_login_policies' CHECK keeps password_min_length from 8 to 64.
const PolicyRow = z.object({ min_length: z.number().int().min(8).max(64), require_symbol: z.boolean() }).strict();

/** The session's tenant's password policy. Throws when the read fails or answers an unexpected row: each caller decides (D45). */
export async function sessionPasswordPolicy(claims: Pick<SessionClaims, "userId">): Promise<PasswordPolicy> {
  const scoped = JSON.stringify({ sub: claims.userId, role: "authenticated" });
  const rows = await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT set_config('request.jwt.claims', ${scoped}, true)`;
    return tx.$queryRaw<unknown[]>`SELECT min_length, require_symbol FROM public.tenant_login_policy(NULL)`;
  });
  if (rows.length !== 1) throw new Error(`tenant_login_policy answered ${rows.length} rows`);
  const row = PolicyRow.parse(rows[0]);
  return { minLength: row.min_length, requireSymbol: row.require_symbol };
}
