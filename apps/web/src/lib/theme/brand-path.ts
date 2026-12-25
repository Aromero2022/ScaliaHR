// D18 (Phase 11, PR 7e-2a): the path that serves one of the published
// version's logos or its favicon to a session of the tenant
// (app/api/brand/<fileId>/<sha256>). Null unless both are as the route takes
// them: a UUID and a SHA-256 in lowercase hex.
// PR 7f-2: Glass's background goes by the same path while the published
// preset is Glass.

const FILE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const SHA256 = /^[0-9a-f]{64}$/;

export function sessionBrandPath(fileId: string | null, sha256: string | null): string | null {
  if (fileId === null || sha256 === null) return null;
  const id = fileId.toLowerCase();
  return FILE_ID.test(id) && SHA256.test(sha256) ? `/api/brand/${id}/${sha256}` : null;
}
