import { z } from "zod";
import { safeError } from "@/lib/errors/safe-error";
import { limitBrandRead } from "@/lib/rate-limit";
import { readPublishedBrandFile } from "@/lib/storage/store";
import { getClaims } from "@/lib/supabase/claims";

// D18 (Phase 11, PR 7e-2a): the logos of the top bar and the favicon of the
// tenant, for any session of it (AAL1 or AAL2; the user's answers 11 and 3 of
// PR 7e-2). It serves a file only when the session has a tenant, the tenant is
// active, and the file is the logo for a light or a dark background or the
// favicon of its published version with that hash (public.tenant_brand_file);
// since PR 7f-2 also Glass's background, as said below.
// The tenant is the one of the session's claims: the path names a file, never
// a tenant. The bucket stays private and /api/files keeps asking AAL2: this
// route reads the bytes on the server, as /login/brand does.
//
// In this order:
//   1. a token of the person's brand_read bucket (120 a minute; it lets the
//      request through when the limiter cannot answer): 429;
//   2. Sec-Fetch-Site same-origin or none (or absent: an older browser);
//   3. zod: the file's UUID and the SHA-256 in lowercase hex, and no query;
//   4. the session's tenant (getClaims): none, and the request is refused;
//   5. readPublishedBrandFile(): the row, the key in the tenant's prefix, and
//      the bytes' size and hash.
// Every refusal of steps 2 to 5 is the same empty 404 (private, no-store), so
// the route does not say whether a file exists, is a draft's or is another
// tenant's. The path names the bytes' hash, so a 200 never changes: private,
// max-age one year, immutable, in the person's own browser only, with the
// headers of /login/brand. An unexpected error is a 500 logged with the
// request id (D27). It has no extension, so the middleware runs on it (the
// request id, the session's cookies and the CSP nonce, D21).
//
// PR 7f-2 (D18, D40; the user's answer 1 on that PR): the same route serves
// the image behind Glass's layer, to any session of the tenant and only while
// its published preset is Glass (tenant_brand_file asks on every request).
// With any other preset published, and for an image of a draft, of a retired
// version or of another tenant, the answer is the 404 of a file that does not
// exist: the same empty body and headers, after the same queries (the
// limiter's and one tenant_brand_file that finds no row; without a session
// the limiter's alone, whatever the file) and with no read of the bucket. So
// neither the answer nor what it costs says whether a company keeps an image.

export const dynamic = "force-dynamic";

const Params = z.object({ fileId: z.guid(), sha256: z.string().regex(/^[0-9a-f]{64}$/) }).strict();
const NO_STORE = { "Cache-Control": "private, no-store" };
const NOT_FOUND = () => new Response(null, { status: 404, headers: NO_STORE });
const SERVER_ERROR = () => new Response(null, { status: 500, headers: NO_STORE });

export async function GET(request: Request, context: { params: Promise<{ fileId: string; sha256: string }> }): Promise<Response> {
  // Everything runs in the try, the limiter too: whatever throws is reported with the request id.
  try {
    const limited = await limitBrandRead();
    if (limited) return limited;

    // Loaded by the app's own pages: another site cannot embed it.
    const site = request.headers.get("sec-fetch-site");
    if (site !== null && site !== "same-origin" && site !== "none") return NOT_FOUND();

    const params = Params.safeParse(await context.params);
    if (!params.success || new URL(request.url).search !== "") return NOT_FOUND();

    const tenantId = (await getClaims())?.tenantId;
    if (!tenantId) return NOT_FOUND();
    const file = await readPublishedBrandFile(tenantId, params.data.fileId.toLowerCase(), params.data.sha256, request.signal);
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
    // The browser went away (a page left, a tab closed) and the read stopped for it: no one reads the answer, and
    // nothing failed on our side. Any other error is reported, even when the browser has gone too.
    if (request.signal.aborted && error instanceof Error && error.name === "AbortError") return SERVER_ERROR();
    await safeError("storage.session_brand_read", error);
    return SERVER_ERROR();
  }
}
