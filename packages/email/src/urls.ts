/**
 * Links in an email may only point at the app: its own origin or one of its
 * tenant subdomains (<tenant>.<host>). A job that tries to send anywhere else
 * is rejected, so a compromised producer cannot turn the templates into a
 * phishing relay.
 */
export function assertAppUrl(raw: string, appBaseUrl: string): string {
  const base = new URL(appBaseUrl);
  const url = new URL(raw);
  const sameProtocol = url.protocol === base.protocol;
  const samePort = url.port === base.port;
  const sameHost = url.hostname === base.hostname || url.hostname.endsWith(`.${base.hostname}`);
  if (!sameProtocol || !samePort || !sameHost || url.username || url.password) {
    throw new Error(`link outside the app origin is not allowed: ${url.origin}`);
  }
  return url.toString();
}

const SLUG = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * The pages a notice links to (D59): the inbox, one request in it (D66, PR
 * 5g: the {{liga}} placeholder), the person's preferences and unsubscribing;
 * and the confirmation of a recovery link (D68, PR 6d-2: recoveryLink).
 */
export type TenantPath =
  | "/inbox"
  | `/inbox/${string}`
  | "/profile/notifications"
  | "/unsubscribe"
  | "/unsubscribe/one-click"
  | "/auth/confirm";

/**
 * A page on the tenant's own subdomain of the app (D21), the only place a
 * link may point (D20): by default the inbox «Mis pendientes» (D59, PR 3). A
 * slug that is not one DNS label is refused, so it can never move the link
 * to another host; a request page needs a request id (a GUID), so nothing
 * else can be appended to the path.
 */
export function tenantUrl(appBaseUrl: string, slug: string, path: TenantPath = "/inbox"): string {
  if (!SLUG.test(slug)) throw new Error("tenant slug is not a DNS label");
  if (path.startsWith("/inbox/") && !GUID.test(path.slice("/inbox/".length))) throw new Error("request link needs a request id");
  const url = new URL(appBaseUrl);
  const base = url.hostname;
  url.hostname = `${slug}.${base}`;
  if (url.hostname !== `${slug}.${base}`) throw new Error("tenant link left the app's domain");
  url.pathname = path;
  url.search = "";
  url.hash = "";
  return url.toString();
}

/**
 * The {{liga}} placeholder (D66, PR 5g): the request's page in the inbox,
 * built from the platform's own base URL and the tenant's slug, never from
 * the tenant's text. A notice without a request links to the inbox.
 */
export function requestLink(appBaseUrl: string, slug: string, requestId: string | null): string {
  return requestId === null ? tenantUrl(appBaseUrl, slug) : tenantUrl(appBaseUrl, slug, `/inbox/${requestId}`);
}

// Auth's recovery token hash: SHA-224 in hexadecimal. A PKCE token (pkce_…) or anything else is refused.
const RECOVERY_TOKEN_HASH = /^[0-9a-f]{56}$/;

/**
 * D68 (Phase 11 PR 6d-2): the recovery link, on the account's own tenant
 * subdomain (D21). The token goes in the fragment, which no browser sends
 * to a server: it stays out of access logs and Referer headers, and
 * /auth/confirm reads it in the page and posts it in a Server Action's body.
 */
export function recoveryLink(appBaseUrl: string, slug: string, tokenHash: string): string {
  if (!RECOVERY_TOKEN_HASH.test(tokenHash)) throw new Error("recovery token hash is not a SHA-224 hex digest");
  const url = new URL(tenantUrl(appBaseUrl, slug, "/auth/confirm"));
  url.hash = tokenHash;
  return url.toString();
}
