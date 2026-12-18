// D75 (Phase 11, PR 7a): a stored file is read through /api/files/<id> with a
// link the server signs for one session. The signature covers the tenant, the
// person (Auth's sub), the file and the expiry, so a link copied out of the page
// serves nobody else and lasts 5 minutes. The browser never talks to Storage:
// the bucket is private and its keys stay on the server.
import "server-only";
import { createHmac, timingSafeEqual } from "node:crypto";
import { z } from "zod";

/** Same shape as NOTIFICATION_LINK_SECRET: at least 32 random bytes in base64url. */
export const StorageLinkSecret = z.string().regex(/^[A-Za-z0-9_-]{43,256}$/);

/** Decision 7 of PR 7: a preview link is valid 5 minutes. */
export const FILE_LINK_TTL_SECONDS = 300;
/** An expiry later than now + TTL + this was not signed here (or the clock moved back). */
const CLOCK_SKEW_SECONDS = 5;

/** The query of a link, bounded before anything is computed. */
export const FileLinkQuery = z
  .object({
    e: z.string().regex(/^[1-9][0-9]{0,11}$/),
    s: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
  })
  .strict();

export interface FileLinkSubject {
  tenantId: string;
  /** Auth's sub (getClaims().userId): the person the link was signed for. */
  authUid: string;
  fileId: string;
}

/** A deployment without the secret cannot sign or check a link: an error, never "invalid link". */
export class FileLinkUnavailable extends Error {
  constructor() {
    super("STORAGE_LINK_SECRET is missing or invalid");
    this.name = "FileLinkUnavailable";
  }
}

function linkSecret(): string {
  const parsed = StorageLinkSecret.safeParse(process.env.STORAGE_LINK_SECRET);
  if (!parsed.success) throw new FileLinkUnavailable();
  return parsed.data;
}

function signature(subject: FileLinkSubject, expires: number, secret: string): string {
  const message = ["v1", subject.tenantId, subject.authUid, subject.fileId, String(expires)]
    .map((part) => part.toLowerCase())
    .join("|");
  return createHmac("sha256", secret).update(message).digest("base64url");
}

/** The path of a link to the file, valid FILE_LINK_TTL_SECONDS from nowMs. Throws FileLinkUnavailable. */
export function signedFileUrl(subject: FileLinkSubject, nowMs: number = Date.now()): string {
  const expires = Math.floor(nowMs / 1000) + FILE_LINK_TTL_SECONDS;
  const query = new URLSearchParams({ e: String(expires), s: signature(subject, expires, linkSecret()) });
  return `/api/files/${encodeURIComponent(subject.fileId)}?${query.toString()}`;
}

/** True when the query was signed here for this subject and has not expired. Throws FileLinkUnavailable. */
export function verifyFileLink(subject: FileLinkSubject, query: z.infer<typeof FileLinkQuery>, nowMs: number = Date.now()): boolean {
  const secret = linkSecret();
  const expires = Number(query.e);
  const now = Math.floor(nowMs / 1000);
  if (expires <= now || expires > now + FILE_LINK_TTL_SECONDS + CLOCK_SKEW_SECONDS) return false;
  const encoder = new TextEncoder();
  const expected = encoder.encode(signature(subject, expires, secret));
  const given = encoder.encode(query.s);
  return expected.length === given.length && timingSafeEqual(expected, given);
}
