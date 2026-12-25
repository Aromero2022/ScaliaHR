import { safeError } from "@/lib/errors/safe-error";
import { readCappedBody, sameOriginRefusal } from "@/lib/http/upload-request";
import { messages } from "@/lib/i18n/es-MX";
import { limitThemeUpload } from "@/lib/rate-limit";
import { ImageGateBusy } from "@/lib/storage/image-gate";
import { EmailLogoTooComplex, ImageRejected } from "@/lib/storage/image";
import { PURPOSE_LIMITS } from "@/lib/storage/purposes";
import { signedFileUrl } from "@/lib/storage/signed-link";
import { storeObject, type StagedFile } from "@/lib/storage/store";
import { imageErrorText } from "@/lib/theme/image-error-text";
import { SPACE_PURPOSE } from "@/lib/theme/image-spaces";
import { authorizeTheme } from "@/lib/theme/theme-authorize";
import { setThemeImage } from "@/lib/theme/theme-images";
import { ThemeImageQuery, ThemeImageSpaceParam, type ThemeImageActionResult } from "@/lib/theme/theme-input";

// D18 (Phase 11, PR 7e-1): PUT /api/theme/images/<space>, the upload of a
// logo or the login's background into the tenant's draft (the user's answers
// 2, 4 and 9). A route and not a Server Action: an action's body is capped at
// 2 MB (next.config.ts) and arrives whole before anything is checked, while
// here the body is read last, and only up to the length the purpose allows.
// In this order, each step before anything costlier:
//   1. a token of the person's theme_upload bucket (10 every 5 minutes; it
//      fails closed): 429 with Retry-After;
//   2. the request came from this page (Sec-Fetch-Site same-origin, Origin =
//      Host): 403;
//   3. zod: the space (logo_light, logo_dark, favicon, login_background,
//      glass_background), the query (the draft and its updated_at, or
//      nothing) and Content-Length: 400, 411 without it, 413 past the
//      purpose's limit;
//   4. a session of the tenant with AAL2 and can() for admin.manage_theme
//      (edit): 401 or 403, 500 when they cannot be read (theme-authorize.ts, as
//      the Server Actions ask);
//   5. the body, read up to the declared length: 413 if it goes past, 400 if
//      it ends short or does not arrive within 60 s (UPLOAD_READ_MS);
//   6. storeObject(): image.ts checks and re-encodes it in one of the
//      process's image slots (image-gate.ts: 503 with Retry-After when the
//      queue is full or the wait runs out), 413, 415 or 422 with the reason;
//      PR 7e-2b: the logo for light backgrounds is stored with its email copy,
//      and the upload fails when the copy cannot be made: 422 with how to
//      simplify the logo when it is over 100 KiB even as a palette PNG, 500
//      otherwise, both with the request id (the user's answers of 2026-12-21
//      and their precision 3 of 2026-12-22);
//   7. one transaction (theme-images.ts): the file's row, the draft as
//      reviewed or a new one, the old file's soft delete and THEME_UPDATED;
//      409 when the screen was out of date.
//      PR 7e-2a (an observation of PR 166): a refusal is no longer a 500. It
//      is 403 when the key, AAL2 or the session was lost since step 4, and
//      422 for a value the database refuses; only the server's own fault is a
//      500 (theme-write.ts, writeWithStatus).
// The answer is the draft as it is now and the image with a signed link, so
// the editor keeps the draft without loading the page again (no
// revalidation: the draft is shown on this page only). Every answer is
// no-store; an unexpected failure carries the request id (D27).
// PR 7g-1: the image arrives already cropped in the browser, and nothing here
// trusts that: every check above runs on it as on any other file. A refusal
// says the space's own limit and what to do (image-error-text.ts).

const im = messages.themeManager.images;
const ie = messages.themeManager.imageErrors;
const NO_STORE = { "Cache-Control": "no-store" } as const;

function answer(status: number, body: ThemeImageActionResult, headers: Record<string, string> = {}): Response {
  return Response.json(body, { status, headers: { ...NO_STORE, ...headers } });
}

function refuse(status: number, error: string, headers?: Record<string, string>): Response {
  return answer(status, { success: false, error }, headers);
}

/** The declared length, or the status that refuses it. */
function declaredLength(request: Request, maxBytes: number): { length: number; status?: never } | { length?: never; status: 400 | 411 | 413 } {
  const header = request.headers.get("content-length");
  if (header === null) return { status: 411 };
  if (!/^\d{1,10}$/.test(header)) return { status: 400 };
  const length = Number(header);
  if (length === 0) return { status: 400 };
  return length > maxBytes ? { status: 413 } : { length };
}

/** The query as one value per key: a key repeated is refused like an unknown one. */
function queryOf(url: string): Record<string, string> | null {
  const params = new URL(url).searchParams;
  const entries = [...params.entries()];
  const query = Object.fromEntries(entries);
  return Object.keys(query).length === entries.length ? query : null;
}

export async function PUT(request: Request, context: { params: Promise<{ space: string }> }): Promise<Response> {
  const limited = await limitThemeUpload();
  if (limited) return limited;
  if (sameOriginRefusal(request) !== null) return refuse(403, ie.badRequest);

  const space = ThemeImageSpaceParam.safeParse((await context.params).space);
  const rawQuery = queryOf(request.url);
  const query = rawQuery === null ? null : ThemeImageQuery.safeParse(rawQuery);
  if (!space.success || query === null || !query.success) return refuse(400, ie.badRequest);
  const purpose = SPACE_PURPOSE[space.data];
  const limits = PURPOSE_LIMITS[purpose];
  const declared = declaredLength(request, limits.maxBytes);
  if (declared.status !== undefined) return refuse(declared.status, declared.status === 413 ? imageErrorText("too_large", limits) : ie.badRequest);

  const auth = await authorizeTheme();
  if (auth.error !== undefined) return refuse(auth.status, auth.error);

  const body = await readCappedBody(request, declared.length);
  if (body.error !== undefined) return refuse(body.error === "too_large" ? 413 : 400, body.error === "too_large" ? imageErrorText("too_large", limits) : ie.badRequest);

  let file: StagedFile;
  try {
    file = await storeObject({ tenantId: auth.scope.tenantId, purpose, bytes: body.bytes, emailCopy: space.data === "logo_light" });
  } catch (error) {
    if (error instanceof ImageGateBusy) return refuse(503, ie.busy, { "Retry-After": String(error.retryAfter) });
    if (error instanceof EmailLogoTooComplex) return refuse(422, await safeError("theme.email_logo", error, ie.emailLogoTooComplex));
    if (error instanceof ImageRejected) {
      const status = error.reason === "unsupported_type" ? 415 : error.reason === "too_large" ? 413 : 422;
      return refuse(status, imageErrorText(error.reason, limits));
    }
    // The server's fault (S3, the SVG rasterizer, the environment): logged with the request id.
    return refuse(500, await safeError("theme.image_store", error, ie.failed));
  }

  const { result: written, status } = await setThemeImage(auth.scope, query.data, space.data, file);
  // The bytes stay without a row: the worker's storage.sweep removes them after 24 hours (D75).
  if (!written.success) return answer(status, written);
  const { draft, image } = written.data;
  try {
    const url = signedFileUrl({ tenantId: auth.scope.tenantId, authUid: auth.scope.userId, fileId: file.id });
    return answer(200, {
      success: true,
      data: { message: im.uploaded(im.spaces[space.data].label, draft.version), draft, image: image && { ...image, url } },
    });
  } catch (error) {
    // Committed, but the link cannot be signed (FileLinkUnavailable, or any other failure): the screen is out of date, so it offers to reload.
    return answer(500, { success: false, error: await safeError("theme.image_link", error, ie.failed), stale: true });
  }
}
