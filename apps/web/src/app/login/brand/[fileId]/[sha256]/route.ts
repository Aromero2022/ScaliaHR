import { z } from "zod";
import { safeError } from "@/lib/errors/safe-error";
import { limitLoginBrand } from "@/lib/rate-limit";
import { readLoginBrandFile } from "@/lib/storage/store";
import { tenantSlugFromHost } from "@/lib/tenant/host";

// D18 (Phase 11, PR 7c): the logo and the background of a subdomain's login,
// before any session (the user's answer 1). It serves a file only when the
// host is a tenant's subdomain, the tenant is active, its published version
// has the opt-in, and the file is that version's logo or background with that
// hash (public.login_brand_file). The bucket stays private and /api/files keeps
// asking AAL2: this route reads the bytes on the server, as /api/files does.
//
// Every refusal is the same 404, so the route does not say whether a tenant or
// a file exists, or whether a tenant has the opt-in. The path names the bytes'
// hash, so a 200 never changes: private, max-age one year, immutable, in the
// visitor's own browser only (a tenant that turns the opt-in off stops serving
// it; a browser that kept it keeps it). The limiter has its own bucket per IP
// (429), and an unexpected error is a 500 logged with the request id. Under
// /login, which the middleware already lets through without a session (D21).

export const dynamic = "force-dynamic";

const Params = z.object({ fileId: z.guid(), sha256: z.string().regex(/^[0-9a-f]{64}$/) }).strict();
const NO_STORE = { "Cache-Control": "private, no-store" };
const NOT_FOUND = () => new Response(null, { status: 404, headers: NO_STORE });
const SERVER_ERROR = () => new Response(null, { status: 500, headers: NO_STORE });

export async function GET(request: Request, context: { params: Promise<{ fileId: string; sha256: string }> }): Promise<Response> {
  const limited = await limitLoginBrand();
  if (limited) return limited;

  // Loaded by the login page itself: another site cannot embed it. A request without Sec-Fetch-Site (an
  // older browser) is not refused.
  const site = request.headers.get("sec-fetch-site");
  if (site !== null && site !== "same-origin" && site !== "none") return NOT_FOUND();

  const params = Params.safeParse(await context.params);
  if (!params.success || new URL(request.url).search !== "") return NOT_FOUND();
  const slug = tenantSlugFromHost(request.headers.get("host"));
  if (slug === null) return NOT_FOUND();

  try {
    const file = await readLoginBrandFile(slug, params.data.fileId.toLowerCase(), params.data.sha256, request.signal);
    if (!file) return NOT_FOUND();
    return new Response(file.bytes, {
      headers: {
        "Cache-Control": "private, max-age=31536000, immutable",
        "Content-Type": file.contentType,
        "Content-Length": String(file.bytes.byteLength),
        "Content-Disposition": "inline",
        "X-Content-Type-Options": "nosniff",
        "Cross-Origin-Resource-Policy": "same-origin",
        "Content-Security-Policy": "default-src 'none'; sandbox",
      },
    });
  } catch (error) {
    await safeError("storage.brand_read", error);
    return SERVER_ERROR();
  }
}
