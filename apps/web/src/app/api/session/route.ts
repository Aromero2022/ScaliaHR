import type { SessionResponse } from "@/lib/auth/session-keeper";
import { limitApi } from "@/lib/rate-limit";
import { getClaims, tokenSecondsLeft } from "@/lib/supabase/claims";

// D67 (Phase 11 PR 5i): what SessionKeeper asks before the token expires. The middleware has
// already renewed the session on this GET when its token was inside auth-js's 90 s margin
// (D34); this answers how long the current token has left, by the server's clock. No input,
// and only that number: no token, no claim.

export const dynamic = "force-dynamic";
const NO_STORE = { "Cache-Control": "private, no-store" };

export async function GET(): Promise<Response> {
  const limited = await limitApi();
  if (limited) return limited;

  const claims = await getClaims();
  if (!claims) return Response.json({ error: "unauthorized" }, { status: 401, headers: NO_STORE });
  // The contract SessionKeeper reads with expiresInFrom (lib/auth/session-keeper.ts).
  return Response.json({ expiresIn: tokenSecondsLeft(claims) } satisfies SessionResponse, { headers: NO_STORE });
}
