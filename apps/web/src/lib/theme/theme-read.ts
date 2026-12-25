// D18 (Phase 11, PR 7c): what «Tema» reads. It runs through prisma_app with
// the session's claims (asSession): theme_versions has no grant to anon or
// authenticated, and its SELECT policy shows the tenant's rows only to a
// holder of admin.manage_theme (view or edit). Every version is read, newest
// first: the draft, the published version and the retired ones (a discarded
// draft, PR 7d, is never shown: «Descartar borrador» took it away). The rows
// carry no person (D47): the screen shows the version, the preset, the
// opt-in, whether it names a logo or a background, and its dates. A read that
// fails, or a row that is not as the table promises, is logged with the
// request id and said: the screen never shows Clean for a tenant whose theme
// it could not read.
import "server-only";
import { z } from "zod";
import { safeError } from "@/lib/errors/safe-error";
import { messages } from "@/lib/i18n/es-MX";
import { asSession, type SessionScope } from "@/lib/workflows/engine";
import { BRAND_FONTS, BRAND_HEX, type BrandFontId } from "./brand";
import { GLASS_VARIANTS, type GlassVariant } from "./glass-variant";
import type { ThemeImageSpace } from "./image-spaces";
import { PRESET_IDS, type PresetId } from "./tokens";

const BrandHex = z.string().regex(BRAND_HEX);

const t = messages.themeManager.errors;

export type ThemeVersionStatus = "draft" | "published" | "retired";

export interface ThemeVersionRow {
  id: string;
  version: number;
  status: ThemeVersionStatus;
  presetId: PresetId;
  /** The brand values (PR 7d); null is the preset's own. The checks of the table: a color or a font of the list. */
  primary: string | null;
  secondary: string | null;
  font: BrandFontId | null;
  loginBrand: boolean;
  hasLogo: boolean;
  /** The login's background. */
  hasBackground: boolean;
  /** PR 7f-2: Glass's background, which a version of any preset may name. */
  hasGlassBackground: boolean;
  /** PR 7f-3: the variant of Glass, which a version of any preset keeps. */
  glassVariant: GlassVariant;
  /** PR 7e-1: the files the version names, by space; filled for the draft and the published version only. */
  images: Record<ThemeImageSpace, StoredThemeImage | null>;
  restoredFrom: number | null;
  /** timestamptz as text, to the microsecond: the draft's updated_at goes back to theme_publish as it was read. */
  updatedAt: string;
  publishedAt: string | null;
  retiredAt: string | null;
}

/** A file a version names, as stored_files describes it (D75). */
export interface StoredThemeImage {
  fileId: string;
  sha256: string;
  width: number;
  height: number;
}

const NO_IMAGES: Record<ThemeImageSpace, StoredThemeImage | null> = {
  logo_light: null,
  logo_dark: null,
  favicon: null,
  login_background: null,
  glass_background: null,
};

export type ThemeManagerRead =
  | { draft: ThemeVersionRow | null; published: ThemeVersionRow | null; history: ThemeVersionRow[]; error: null }
  | { draft: null; published: null; history: []; error: string };

const StoredImageRow = z
  .object({ id: z.guid(), sha256: z.string().regex(/^[0-9a-f]{64}$/), width: z.number().int().min(1), height: z.number().int().min(1) })
  .strict();

const Row = z
  .object({
    id: z.guid(),
    version: z.number().int().min(1),
    status: z.enum(["draft", "published", "retired"]),
    preset_id: z.enum(PRESET_IDS),
    primary_color: BrandHex.nullable(),
    secondary_color: BrandHex.nullable(),
    font_id: z.enum(BRAND_FONTS).nullable(),
    login_brand: z.boolean(),
    has_logo: z.boolean(),
    has_background: z.boolean(),
    has_glass_background: z.boolean(),
    glass_variant: z.enum(GLASS_VARIANTS),
    logo_light_file_id: z.guid().nullable(),
    logo_dark_file_id: z.guid().nullable(),
    login_background_file_id: z.guid().nullable(),
    // PR 7e-2a: the tab's icon.
    favicon_file_id: z.guid().nullable(),
    // PR 7f-2: Glass's background.
    glass_background_file_id: z.guid().nullable(),
    restored_from_version: z.number().int().min(1).nullable(),
    updated_at: z.string().min(1),
    published_at: z.string().min(1).nullable(),
    retired_at: z.string().min(1).nullable(),
  })
  .strict();

function toRow(raw: z.infer<typeof Row>): ThemeVersionRow {
  return {
    id: raw.id,
    version: raw.version,
    status: raw.status,
    presetId: raw.preset_id,
    primary: raw.primary_color,
    secondary: raw.secondary_color,
    font: raw.font_id,
    loginBrand: raw.login_brand,
    hasLogo: raw.has_logo,
    hasBackground: raw.has_background,
    hasGlassBackground: raw.has_glass_background,
    glassVariant: raw.glass_variant,
    images: NO_IMAGES,
    restoredFrom: raw.restored_from_version,
    updatedAt: raw.updated_at,
    publishedAt: raw.published_at,
    retiredAt: raw.retired_at,
  };
}

/**
 * The tenant's versions for the screen: the draft, the published version and
 * the history (published and retired, newest first). A session without the
 * key reads no row, the same as a tenant that never saved a theme: the page
 * asks can() before it reads.
 */
export async function loadThemeManager(scope: SessionScope): Promise<ThemeManagerRead> {
  try {
    const { parsed, files } = await asSession(scope, async (tx) => {
      const raw = await tx.$queryRaw<unknown[]>`
        SELECT t.id::text AS id, t.version, t.status, t.preset_id, t.primary_color, t.secondary_color, t.font_id,
          t.login_brand,
          (t.logo_light_file_id IS NOT NULL OR t.logo_dark_file_id IS NOT NULL) AS has_logo,
          t.login_background_file_id IS NOT NULL AS has_background,
          t.glass_background_file_id IS NOT NULL AS has_glass_background, t.glass_variant,
          t.logo_light_file_id::text AS logo_light_file_id, t.logo_dark_file_id::text AS logo_dark_file_id,
          t.login_background_file_id::text AS login_background_file_id, t.favicon_file_id::text AS favicon_file_id,
          t.glass_background_file_id::text AS glass_background_file_id,
          t.restored_from_version, t.updated_at::text AS updated_at,
          t.published_at::text AS published_at, t.retired_at::text AS retired_at
        FROM public.theme_versions t
        WHERE t.tenant_id = ${scope.tenantId}::uuid AND t.status <> 'discarded'
        ORDER BY t.version DESC`;
      const parsed = z.array(Row).parse(raw);
      // PR 7e-1: the files of the draft and the published version, which the editor shows, by their primary key.
      const named = parsed
        .filter((row) => row.status === "draft" || row.status === "published")
        .flatMap((row) => [
          row.logo_light_file_id,
          row.logo_dark_file_id,
          row.favicon_file_id,
          row.login_background_file_id,
          row.glass_background_file_id,
        ])
        .filter((id): id is string => id !== null);
      const files =
        named.length === 0
          ? []
          : await tx.$queryRaw<unknown[]>`
              SELECT f.id::text AS id, f.sha256, f.width, f.height
              FROM public.stored_files f
              WHERE f.tenant_id = ${scope.tenantId}::uuid AND f.id = ANY(${named}::uuid[]) AND f.deleted_at IS NULL`;
      return { parsed, files };
    });
    const stored = new Map(z.array(StoredImageRow).parse(files).map((f) => [f.id, { fileId: f.id, sha256: f.sha256, width: f.width, height: f.height }]));
    const imageOf = (id: string | null): StoredThemeImage | null => {
      if (id === null) return null;
      // A version names only live files (theme_version_guard), and a named file is never deleted (stored_file_guard).
      const image = stored.get(id);
      if (!image) throw new Error(`theme versions: file ${id} is named but not readable`);
      return image;
    };
    const withImages = (row: z.infer<typeof Row>): ThemeVersionRow =>
      row.status === "retired"
        ? toRow(row)
        : {
            ...toRow(row),
            images: {
              logo_light: imageOf(row.logo_light_file_id),
              logo_dark: imageOf(row.logo_dark_file_id),
              favicon: imageOf(row.favicon_file_id),
              login_background: imageOf(row.login_background_file_id),
              glass_background: imageOf(row.glass_background_file_id),
            },
          };
    const rows = parsed.map(withImages);
    const drafts = rows.filter((row) => row.status === "draft");
    const published = rows.filter((row) => row.status === "published");
    // The partial unique indexes keep one of each: more is a broken table, never a choice to make here.
    if (drafts.length > 1 || published.length > 1) {
      throw new Error(`theme versions: ${drafts.length} drafts and ${published.length} published for tenant ${scope.tenantId}`);
    }
    return {
      draft: drafts[0] ?? null,
      published: published[0] ?? null,
      history: rows.filter((row) => row.status !== "draft"),
      error: null,
    };
  } catch (error) {
    return { draft: null, published: null, history: [], error: await safeError("theme.load", error, t.loadError) };
  }
}
