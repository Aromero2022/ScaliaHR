import { z } from "zod";
import { safeError } from "@/lib/errors/safe-error";
import { limitFileRead } from "@/lib/rate-limit";
import { FILE_LINK_TTL_SECONDS, FileLinkQuery, verifyFileLink } from "@/lib/storage/signed-link";
import { readStoredFile } from "@/lib/storage/store";
import { getClaims } from "@/lib/supabase/claims";

// D75 (Phase 11, PR 7a): serves a stored file (logo, favicon, backgrounds,
// banner) to the person a link was signed for. The link comes from
// signedFileUrl(), which the server calls only after its own authorization
// check (the Theme Manager's pages, PR 7c onward); here the request must carry
// a session of the same tenant and person with AAL2, a signature that holds and
// has not expired (5 minutes), and the file must be live in that tenant (RLS)
// with bytes that match their hash. The browser never reaches Storage.
//
// Every refusal is the same 404, so the route does not say whether a file
// exists (D62). The bytes of a file id never change (the row freezes its hash),
// so a 200 may stay in the person's own browser cache while the link holds
// (PR 7c): private, max-age the seconds the signature has left, immutable.
// Refusals are never stored. The limiter answers 429 (PR 7e-1: its own file_read bucket, so the images of
// «Tema» do not spend the person's api tokens), and an unexpected error 500, logged
// with the request id. The path never ends in an image extension, so the
// middleware (session and tenant host, D21) runs on it.

export const dynamic = "force-dynamic";

const Params = z.object({ fileId: z.guid() }).strict();
const NO_STORE = { "Cache-Control": "private, no-store" };
const NOT_FOUND = () => new Response(null, { status: 404, headers: NO_STORE });
const SERVER_ERROR = () => new Response(null, { status: 500, headers: NO_STORE });

export async function GET(request: Request, context: { params: Promise<{ fileId: string }> }): Promise<Response> {
  const limited = await limitFileRead();
  if (limited) return limited;

  // An image is loaded by the app's own pages: another site cannot embed or fetch it with the person's
  // cookies. A request without Sec-Fetch-Site (an older browser) is not refused.
  const site = request.headers.get("sec-fetch-site");
  if (site !== null && site !== "same-origin" && site !== "none") return NOT_FOUND();

  const params = Params.safeParse(await context.params);
  const query = FileLinkQuery.safeParse(Object.fromEntries(new URL(request.url).searchParams));
  if (!params.success || !query.success) return NOT_FOUND();
  const fileId = params.data.fileId.toLowerCase();

  try {
    const claims = await getClaims();
    if (!claims?.tenantId || claims.aal !== "aal2") return NOT_FOUND();
    if (!verifyFileLink({ tenantId: claims.tenantId, authUid: claims.userId, fileId }, query.data)) return NOT_FOUND();

    const file = await readStoredFile({ userId: claims.userId, tenantId: claims.tenantId, aal: "aal2" }, fileId, request.signal);
    if (!file) return NOT_FOUND();
    const left = Math.min(FILE_LINK_TTL_SECONDS, Math.max(0, Number(query.data.e) - Math.floor(Date.now() / 1000)));
    return new Response(file.bytes, {
      headers: {
        "Cache-Control": `private, max-age=${left}, immutable`,
        "Content-Type": file.contentType,
        "Content-Length": String(file.bytes.byteLength),
        "Content-Disposition": "inline",
        "X-Content-Type-Options": "nosniff",
        "Cross-Origin-Resource-Policy": "same-origin",
        "Content-Security-Policy": "default-src 'none'; sandbox",
      },
    });
  } catch (error) {
    await safeError("storage.file_read", error);
    return SERVER_ERROR();
  }
}
