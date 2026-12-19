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
  hasBackground: boolean;
  restoredFrom: number | null;
  /** timestamptz as text, to the microsecond: the draft's updated_at goes back to theme_publish as it was read. */
  updatedAt: string;
  publishedAt: string | null;
  retiredAt: string | null;
}

export type ThemeManagerRead =
  | { draft: ThemeVersionRow | null; published: ThemeVersionRow | null; history: ThemeVersionRow[]; error: null }
  | { draft: null; published: null; history: []; error: string };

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
    const raw = await asSession(
      scope,
      (tx) => tx.$queryRaw<unknown[]>`
        SELECT t.id::text AS id, t.version, t.status, t.preset_id, t.primary_color, t.secondary_color, t.font_id,
          t.login_brand,
          (t.logo_light_file_id IS NOT NULL OR t.logo_dark_file_id IS NOT NULL) AS has_logo,
          t.login_background_file_id IS NOT NULL AS has_background,
          t.restored_from_version, t.updated_at::text AS updated_at,
          t.published_at::text AS published_at, t.retired_at::text AS retired_at
        FROM public.theme_versions t
        WHERE t.tenant_id = ${scope.tenantId}::uuid AND t.status <> 'discarded'
        ORDER BY t.version DESC`,
    );
    const rows = z.array(Row).parse(raw).map(toRow);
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
