import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { randomBytes, randomUUID } from "node:crypto";
import {
  FILE_LINK_TTL_SECONDS,
  FileLinkQuery,
  FileLinkUnavailable,
  signedFileUrl,
  verifyFileLink,
  type FileLinkSubject,
} from "@/lib/storage/signed-link";

/** D75 (Phase 11, PR 7a): the link to a stored file. The secret is generated per run. */

const subject: FileLinkSubject = { tenantId: randomUUID(), authUid: randomUUID(), fileId: randomUUID() };
const now = Date.UTC(2026, 11, 18, 12, 0, 0);
let saved: string | undefined;

beforeEach(() => {
  saved = process.env.STORAGE_LINK_SECRET;
  process.env.STORAGE_LINK_SECRET = randomBytes(32).toString("base64url");
});
afterEach(() => {
  if (saved === undefined) delete process.env.STORAGE_LINK_SECRET;
  else process.env.STORAGE_LINK_SECRET = saved;
});

function queryOf(url: string) {
  const parsed = new URL(url, "http://localhost");
  return { path: parsed.pathname, query: FileLinkQuery.parse(Object.fromEntries(parsed.searchParams)) };
}

describe("signed file links (D75)", () => {
  it("points at the file's route and expires after 5 minutes", () => {
    const { path, query } = queryOf(signedFileUrl(subject, now));
    expect(path).toBe(`/api/files/${subject.fileId}`);
    expect(Number(query.e)).toBe(now / 1000 + FILE_LINK_TTL_SECONDS);
    expect(verifyFileLink(subject, query, now)).toBe(true);
    expect(verifyFileLink(subject, query, now + (FILE_LINK_TTL_SECONDS - 1) * 1000)).toBe(true);
    expect(verifyFileLink(subject, query, now + FILE_LINK_TTL_SECONDS * 1000)).toBe(false);
  });

  it("serves only the tenant, person and file it was signed for", () => {
    const { query } = queryOf(signedFileUrl(subject, now));
    for (const other of [
      { ...subject, tenantId: randomUUID() },
      { ...subject, authUid: randomUUID() },
      { ...subject, fileId: randomUUID() },
    ]) {
      expect(verifyFileLink(other, query, now)).toBe(false);
    }
  });

  it("refuses a changed expiry or signature, and an expiry it would not have signed", () => {
    const { query } = queryOf(signedFileUrl(subject, now));
    expect(verifyFileLink(subject, { ...query, e: String(Number(query.e) + 60) }, now)).toBe(false);
    const flipped = `${query.s.slice(0, -1)}${query.s.endsWith("A") ? "B" : "A"}`;
    expect(verifyFileLink(subject, { ...query, s: flipped }, now)).toBe(false);
    // Signed with this secret, but further ahead than a link made now: refused.
    const later = queryOf(signedFileUrl(subject, now + 3600_000)).query;
    expect(verifyFileLink(subject, later, now)).toBe(false);
  });

  it("no longer verifies once the secret changes", () => {
    const { query } = queryOf(signedFileUrl(subject, now));
    process.env.STORAGE_LINK_SECRET = randomBytes(32).toString("base64url");
    expect(verifyFileLink(subject, query, now)).toBe(false);
  });

  it("bounds the query before computing anything", () => {
    const { query } = queryOf(signedFileUrl(subject, now));
    expect(FileLinkQuery.safeParse({ ...query, x: "1" }).success).toBe(false);
    expect(FileLinkQuery.safeParse({ ...query, e: "0" }).success).toBe(false);
    expect(FileLinkQuery.safeParse({ ...query, e: "1".repeat(13) }).success).toBe(false);
    expect(FileLinkQuery.safeParse({ ...query, s: `${query.s}A` }).success).toBe(false);
    expect(FileLinkQuery.safeParse({ e: query.e }).success).toBe(false);
  });

  it("is an error, not an invalid link, without a usable secret", () => {
    const { query } = queryOf(signedFileUrl(subject, now));
    for (const value of [undefined, "", "short", "x".repeat(42), `${"x".repeat(43)}+`]) {
      if (value === undefined) delete process.env.STORAGE_LINK_SECRET;
      else process.env.STORAGE_LINK_SECRET = value;
      expect(() => signedFileUrl(subject, now)).toThrow(FileLinkUnavailable);
      expect(() => verifyFileLink(subject, query, now)).toThrow(FileLinkUnavailable);
    }
  });
});
