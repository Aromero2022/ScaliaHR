// D69: the one check of every post-MFA destination (`next`), wherever it is read or built: the two MFA
// pages, the middleware, requireAal2, the change of password's step and its form. Its own module, so the
// pages that import only the MFA policy (the login form) do not carry zod.
import * as z from "zod/mini";
import { isMfaPath } from "./mfa-policy";

/** Where a destination that is refused, or missing, sends the person. */
export const DEFAULT_NEXT_PATH = "/dashboard";

/** The longest destination accepted, once decoded; a longer one is refused. */
const NEXT_PATH_MAX_LENGTH = 2048;

// The base a destination is resolved against. It is only parsed, never fetched (.invalid never resolves,
// RFC 2606): a path relative to it keeps its origin the same way it keeps the browser's.
const SAME_ORIGIN_BASE = "https://same-origin.invalid";

// A leading "/" and then only RFC 3986's unreserved characters and its reserved ones but "[" and "]". So no "%"
// (nothing encoded is left), no backslash, space or control character, and nothing outside ASCII (a Unicode
// look-alike of "/"); and, with only these, the canonical check below gives the same answer in every URL parser.
const NEXT_PATH_CHARS = /^\/[A-Za-z0-9._~!$&'()*+,;=:@/?#-]*$/;

/**
 * Resolved against SAME_ORIGIN_BASE, the path keeps that origin, comes back unchanged by the URL parser (no dot
 * segments, no re-encoding), and is not an MFA step. zod runs this refine even when the regex failed, so `new URL` can get any string: the
 * catch keeps a value it cannot parse a refusal, not an exception.
 */
function isCanonicalSameOriginPath(path: string): boolean {
  if (path.includes("//")) return false;
  try {
    const url = new URL(path, SAME_ORIGIN_BASE);
    return url.origin === SAME_ORIGIN_BASE && `${url.pathname}${url.search}${url.hash}` === path && !isMfaPath(url.pathname);
  } catch {
    return false;
  }
}

// zod/mini, the tree-shakable build: the client pages carry only what this check uses.
const nextPathSchema = z.string().check(z.maxLength(NEXT_PATH_MAX_LENGTH), z.regex(NEXT_PATH_CHARS), z.refine(isCanonicalSameOriginPath));

/**
 * Decodes the value once, then accepts only a canonical path of this same origin (NEXT_PATH_CHARS,
 * isCanonicalSameOriginPath) and returns that decoded path. Anything else gives DEFAULT_NEXT_PATH, with no
 * error: the step still ends on a page of the app. The pages pass the value of searchParams.get(), already
 * decoded once, so this is its second decode; the middleware passes the pathname still encoded. Either way, a
 * "%" left after this decode is refused.
 */
export function safeNextPath(next: string | null | undefined): string {
  if (!next) return DEFAULT_NEXT_PATH;
  let decoded: string;
  try {
    decoded = decodeURIComponent(next);
  } catch {
    return DEFAULT_NEXT_PATH;
  }
  const result = nextPathSchema.safeParse(decoded);
  return result.success ? result.data : DEFAULT_NEXT_PATH;
}
