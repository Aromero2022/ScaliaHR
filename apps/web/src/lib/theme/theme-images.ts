// D18 (Phase 11, PR 7e-1): the images of the tenant's draft, as the user
// decided on 2026-12-21 (answers 4 and 5). An upload or «Quitar» changes the
// draft at once, in one transaction under the session's claims and AAL2
// (theme-write.ts): the file's row (recordStoredFile; storeObject() wrote the
// bytes before, outside any transaction), the draft as reviewed (lockedDraft:
// if its updated_at is not the one the screen read, the same conflict as a
// save, and another person's draft is never overwritten) or a new draft with
// the published version's values, the space's column, the old file's soft
// delete and the THEME_UPDATED entry (save_draft) with both files' ids and
// SHA-256.
//
// The old file is soft-deleted only when no other version names it (a
// published, retired or discarded one keeps it; the worker purges a deleted
// file's bytes after 30 days). The database's guard refuses the delete of a
// file any version names (storage.file_in_use), so a race reaches the person
// as the draft's conflict. Only the upload route and «Tema»'s Server Actions
// import this module (__tests__/theme/theme-paths.test.ts).
// PR 7e-2b: the logo for light backgrounds is recorded with its email copy
// (recordStoredFile), and the database soft-deletes the copy with its logo, so
// release() deletes only the logo.
import "server-only";
import { Prisma } from "@/lib/db/tenant-client";
import { recordStoredFile, softDeleteStoredFile, type StagedFile } from "@/lib/storage/store";
import type { Tx } from "@/lib/rbp/session-write";
import { DEFAULT_GLASS_VARIANT } from "./glass-variant";
import { SPACE_PURPOSE, type ThemeImageSpace } from "./image-spaces";
import type { RemoveThemeImageInput, ThemeDraftRefInput, ThemeDraftStamp } from "./theme-input";
import {
  audit,
  change,
  lockedDraft,
  publishedForNewDraft,
  t,
  ThemeRefusal,
  type ThemeResult,
  type ThemeScope,
  type ThemeValues,
  type ThemeWriteAnswer,
  write,
  writeWithStatus,
} from "./theme-write";

/** The column of theme_versions each space names its file in: a new space does not compile without one. */
const COLUMN = {
  logo_light: "logo_light_file_id",
  logo_dark: "logo_dark_file_id",
  favicon: "favicon_file_id",
  login_background: "login_background_file_id",
  glass_background: "glass_background_file_id",
} as const satisfies Record<ThemeImageSpace, Extract<keyof ThemeValues, `${string}_file_id`>>;

/** The columns as SQL identifiers (constants of this module, never input), for the UPDATE and release(). */
const SQL_COLUMN = Object.fromEntries(Object.entries(COLUMN).map(([space, column]) => [space, Prisma.raw(column)])) as Record<ThemeImageSpace, Prisma.Sql>;
const NAMED = Prisma.join(Object.values(COLUMN).map((column) => Prisma.raw(`v.${column}`)));

/** A tenant without a published version uses Clean: a draft started by an image starts from it. */
const CLEAN: ThemeValues = {
  preset_id: "clean",
  login_brand: false,
  logo_light_file_id: null,
  logo_dark_file_id: null,
  login_background_file_id: null,
  favicon_file_id: null,
  glass_background_file_id: null,
  glass_variant: DEFAULT_GLASS_VARIANT,
  primary_color: null,
  secondary_color: null,
  font_id: null,
};

/** The space's image as stored_files describes it, or null once removed. */
type WrittenImage = { fileId: string; sha256: string; width: number; height: number } | null;

/**
 * What an image write did. PR 7e-2a (an observation of PR 166): a union, so a write that changed nothing («Quitar»
 * twice: the draft already had no image there, and nothing was written or audited) never says it created a draft.
 */
export type ThemeImageWrite =
  | { draft: ThemeDraftStamp; image: WrittenImage; changed: true; created: boolean }
  | { draft: ThemeDraftStamp; image: WrittenImage; changed: false; created: false };

async function fileHash(tx: Tx, fileId: string | null): Promise<{ id: string; sha256: string } | null> {
  if (fileId === null) return null;
  const [row] = await tx.$queryRaw<{ sha256: string }[]>`SELECT sha256 FROM public.stored_files WHERE id = ${fileId}::uuid`;
  // A version names only live files (theme_version_guard), and a named file cannot be deleted (stored_file_guard).
  if (!row) throw new Error("theme image: the draft names a file that is not readable");
  return { id: fileId, sha256: row.sha256 };
}

/** Soft-deletes the file the draft no longer names, unless another version names it. True when it was deleted. */
async function release(tx: Tx, scope: ThemeScope, fileId: string): Promise<boolean> {
  const [use] = await tx.$queryRaw<{ named: boolean }[]>`
    SELECT EXISTS (
      SELECT 1 FROM public.theme_versions v
      WHERE v.tenant_id = ${scope.tenantId}::uuid
        AND ${fileId}::uuid IN (${NAMED})
    ) AS named`;
  return use?.named === false ? softDeleteStoredFile(tx, fileId) : false;
}

async function setImage(
  tx: Tx,
  scope: ThemeScope,
  ref: ThemeDraftRefInput | null,
  space: ThemeImageSpace,
  file: StagedFile | null,
): Promise<ThemeImageWrite> {
  if (file !== null) {
    // The route stores the upload for this space's purpose and the session's tenant: anything else is a bug.
    if (file.purpose !== SPACE_PURPOSE[space] || file.tenantId !== scope.tenantId) throw new Error("theme image: the file is not this space's");
    // PR 7e-2b: the logo for light backgrounds always comes with its email copy, and no other image has one.
    if ((space === "logo_light") !== (file.emailCopy !== null)) throw new Error("theme image: the email copy does not match the space");
    await recordStoredFile(tx, file);
  }
  const column = COLUMN[space];
  const next = file?.id ?? null;
  const image = file && { fileId: file.id, sha256: file.sha256, width: file.width, height: file.height };

  let before: ThemeValues | null;
  let draft: ThemeDraftStamp;
  let created: boolean;
  if (ref === null) {
    before = await publishedForNewDraft(tx, scope);
    // The screen showed the published image to remove, and the published version no longer has it.
    if ((before?.[column] ?? null) === next) throw new ThemeRefusal(t.publishedChanged, true);
    const after: ThemeValues = { ...(before ?? CLEAN), [column]: next };
    const [row] = await tx.$queryRaw<{ id: string; version: number; updated_at: string }[]>`
      INSERT INTO public.theme_versions
        (tenant_id, preset_id, login_brand, logo_light_file_id, logo_dark_file_id, login_background_file_id,
         favicon_file_id, glass_background_file_id, glass_variant, primary_color, secondary_color, font_id)
      VALUES (${scope.tenantId}::uuid, ${after.preset_id}, ${after.login_brand}, ${after.logo_light_file_id}::uuid,
        ${after.logo_dark_file_id}::uuid, ${after.login_background_file_id}::uuid, ${after.favicon_file_id}::uuid,
        ${after.glass_background_file_id}::uuid, ${after.glass_variant}, ${after.primary_color}, ${after.secondary_color},
        ${after.font_id})
      RETURNING id::text AS id, version, updated_at::text AS updated_at`;
    draft = { id: row.id, updatedAt: row.updated_at, version: row.version };
    created = true;
  } else {
    const locked = await lockedDraft(tx, scope, ref);
    before = locked;
    if (locked[column] === next) {
      return { draft: { id: locked.id, updatedAt: ref.updatedAt, version: locked.version }, created: false, changed: false, image };
    }
    const [row] = await tx.$queryRaw<{ updated_at: string }[]>`
      UPDATE public.theme_versions SET ${SQL_COLUMN[space]} = ${next}::uuid
      WHERE tenant_id = ${scope.tenantId}::uuid AND id = ${locked.id}::uuid
      RETURNING updated_at::text AS updated_at`;
    draft = { id: locked.id, updatedAt: row.updated_at, version: locked.version };
    created = false;
  }

  const old = before?.[column] ?? null;
  const oldFile = await fileHash(tx, old);
  // A new draft copies the published version's files: the published version still names the old one.
  const deleted = old !== null && !created ? await release(tx, scope, old) : false;
  await audit(tx, draft.id, {
    action: "save_draft",
    version: draft.version,
    ...change(before, { ...(before ?? CLEAN), [column]: next }),
    image: { space, before: oldFile, after: file && { id: file.id, sha256: file.sha256 }, before_deleted: deleted },
  });
  return { draft, created, changed: true, image };
}

/**
 * The upload route: the staged file becomes the space's image of the draft as reviewed, or of a new draft. PR 7e-2a:
 * with the status the route answers with (409 out of date, 403 the key or AAL2 lost, 422 refused, 500 the server's).
 */
export function setThemeImage(
  scope: ThemeScope,
  ref: ThemeDraftRefInput | null,
  space: ThemeImageSpace,
  file: StagedFile,
): Promise<ThemeWriteAnswer<ThemeImageWrite>> {
  return writeWithStatus("theme.image_upload", scope, (tx) => setImage(tx, scope, ref, space, file));
}

/** «Quitar»: the draft as reviewed, or a new draft from the published version, no longer names the space's image. */
export function removeThemeImage(scope: ThemeScope, input: RemoveThemeImageInput): Promise<ThemeResult<ThemeImageWrite>> {
  return write("theme.image_remove", scope, (tx) => setImage(tx, scope, input.draft, input.space, null));
}
