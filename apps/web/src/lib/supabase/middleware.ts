import { createServerClient } from "@supabase/ssr";
import { NextResponse, type NextRequest } from "next/server";
import {
  PASSWORD_CHANGE_PATH,
  aalFromClaims,
  isMfaStepToken,
  isPasswordChangeStepPath,
  mfaRequiredFromClaims,
  mfaStepFor,
  passwordChangeRequiredFromClaims,
  requiresAal2,
} from "@/lib/auth/mfa-policy";
import { safeNextPath } from "@/lib/auth/next-path";
import { COMPANY_CODE_COOKIE, requestedTenant, tenantAccessAllowed, tenantNotFound } from "@/lib/tenant/host";
import { REQUEST_ID_HEADER, TENANT_ID_HEADER } from "@/lib/log/request-context";
import { isServerActionRequest, keepSessionDuringAction } from "./action-session";
import { supabaseServerTarget } from "./server-url";

// D59 (PR 4): /unsubscribe is an email's link, opened without a session; its token authorizes it.
const PUBLIC_PATHS = ["/login", "/auth", "/signup", "/unsubscribe"];

export async function updateSession(request: NextRequest) {
  let supabaseResponse = NextResponse.next({ request });
  const target = supabaseServerTarget();

  const supabase = createServerClient(
    target.url,
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
    {
      cookieOptions: { name: target.cookieName },
      cookies: {
        getAll() {
          return request.cookies.getAll();
        },
        setAll(cookiesToSet) {
          cookiesToSet.forEach(({ name, value }) =>
            request.cookies.set(name, value)
          );
          supabaseResponse = NextResponse.next({ request });
          cookiesToSet.forEach(({ name, value, options }) =>
            supabaseResponse.cookies.set(name, value, options)
          );
        },
      },
    }
  );
  // D67: a Server Action renews nothing while its token has 10 s or more left; the next GET renews it.
  // Right after creating the client, with no await: its INITIAL_SESSION listeners read the session.
  if (isServerActionRequest(request.headers)) keepSessionDuringAction(supabase);

  // D34: getClaims() checks the JWT's signature against Supabase Auth's public
  // keys (fetched once and cached) and refreshes an expired session, so the
  // cookie keeps carrying the latest JWT from custom_access_token_hook. Unlike
  // getUser() it makes no call to Auth on every request.
  const { data: claimsData } = await supabase.auth.getClaims();
  const claims = claimsData?.claims ?? null;
  const user = claims?.sub ? { id: claims.sub } : null;

  const pathname = request.nextUrl.pathname;
  const isPublic = PUBLIC_PATHS.some((p) => pathname.startsWith(p));

  if (!user && !isPublic) {
    const url = request.nextUrl.clone();
    url.pathname = "/login";
    return NextResponse.redirect(url);
  }

  if (user) {

    // D27: logs downstream carry the token's tenant. NextResponse.next() copies
    // the request headers when it is created, so rebuild it (keeping any
    // refreshed session cookies) after setting the header.
    if (typeof claims?.tenant_id === "string" && claims.tenant_id !== "") {
      request.headers.set(TENANT_ID_HEADER, claims.tenant_id);
      const forwarded = NextResponse.next({ request });
      supabaseResponse.cookies.getAll().forEach((cookie) => forwarded.cookies.set(cookie));
      supabaseResponse = forwarded;
    }

    // D21: the tenant of the subdomain or company code must be the token's
    // tenant and active; every refusal gets the same 404. Anonymous visitors
    // are never told whether a tenant exists: they all get the login redirect.
    // D68 (item 4 amends D21): a token that must still take the MFA step carries
    // no tenant_id (decision 17), so the lookup would refuse it before the step.
    // It skips the lookup and reaches only the MFA step (the redirect below), on
    // any host; sign-out runs in the browser (auth.signOut()) and the public
    // paths stay as they are. The protected layout refuses a suspended tenant
    // for it through users.auth_uid. Every other token keeps D21's order.
    // PR 6b-2: so does a token with a required change of password, which the
    // hook also gives no tenant_id; the change's page refuses a suspended tenant.
    const passwordChange = passwordChangeRequiredFromClaims(claims);
    if (!isPublic && !isMfaStepToken(claims) && !passwordChange) {
      const requested = requestedTenant(
        request.headers.get("host"),
        request.cookies.get(COMPANY_CODE_COOKIE)?.value,
      );
      const tokenTenant = typeof claims?.tenant_id === "string" ? claims.tenant_id : "";
      // D64 (PR 3c, option A): looked up in every request, by primary key or
      // slug, so a tenant suspended is refused by the next request in every
      // web process (D36); nothing is remembered across requests.
      const allowed = await tenantAccessAllowed(supabase, requested, tokenTenant, {
        requestId: request.headers.get(REQUEST_ID_HEADER) ?? undefined,
        tenantId: tokenTenant || undefined,
      });
      if (!allowed) {
        const refused = tenantNotFound();
        // Keep a refreshed session: dropping its cookies would reuse a rotated refresh token.
        supabaseResponse.cookies.getAll().forEach((cookie) => refused.cookies.set(cookie));
        return refused;
      }
    }

    // D68 (PR 6b-2, item 4): a required change of password before anything else but the MFA step
    // (a step token is sent there below first) and the public paths. A redirect alone is not the
    // guarantee: the token has no tenant_id, so RLS shows it nothing anyway.
    if (claims && passwordChange && !isMfaStepToken(claims) && !isPublic && !isPasswordChangeStepPath(pathname)) {
      const url = request.nextUrl.clone();
      url.pathname = PASSWORD_CHANGE_PATH;
      url.search = "";
      const change = NextResponse.redirect(url);
      // D67: keep a session renewed in this request, as the other redirects do.
      supabaseResponse.cookies.getAll().forEach((cookie) => change.cookies.set(cookie));
      return change;
    }

    // D63 (G4): AAL2 everywhere for whoever holds an administrator permission (rbp_admin), not by app_role;
    // D68 (item 5): and for everyone when the tenant requires MFA of everyone (mfa_all).
    if (claims && requiresAal2(pathname, mfaRequiredFromClaims(claims)) && aalFromClaims(claims) !== "aal2") {
      const { data: aal } = await supabase.auth.mfa.getAuthenticatorAssuranceLevel();
      const url = request.nextUrl.clone();
      url.pathname = mfaStepFor(aal?.nextLevel);
      url.search = "";
      // D69: the destination goes through the same check as on the MFA pages; a path it refuses becomes /dashboard.
      url.searchParams.set("next", safeNextPath(pathname));
      const mfaStep = NextResponse.redirect(url);
      // D67: like the tenant refusal, keep a session renewed in this request; dropping its cookies
      // would leave the browser with a refresh token Auth already rotated.
      supabaseResponse.cookies.getAll().forEach((cookie) => mfaStep.cookies.set(cookie));
      return mfaStep;
    }
  }

  return supabaseResponse;
}
