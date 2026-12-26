// D18 (Phase 11, PR 7c): the writes of «Tema». They run through prisma_app
// with the session's claims and its AAL2 (asSession): the policies of
// 20270104000100 ask admin.manage_theme (edit) and requesting_aal2() for
// every INSERT and UPDATE (a RESTRICTIVE pair keeps both whatever permissive
// policy comes later), prisma_app holds INSERT and UPDATE of the writable
// columns only, and the guard refuses the rest (a published version never
// changes; only theme_publish makes a draft published). Saving the draft
// locks the draft the administrator reviewed (only if its updated_at is the
// one they saw) and writes its audit entry, THEME_UPDATED with the old and
// the new values, in the same transaction. Publishing is theme_publish(),
// restoring theme_restore() and going back to Clean theme_reset(): each asks
// the key and AAL2 itself and writes its own THEME_UPDATED. Nothing is
// deleted. Only app/(protected)/admin-center/theme/actions.ts imports this
// module (__tests__/theme/theme-paths.test.ts).
//
// PR 7d: the draft carries the brand values too. A primary color under 3:1
// is refused here with brandProblems() before anything is written, and by the
// database's CHECK (theme_versions_primary_contrast) for a write that does
// not come through here; the person reads the same plain text either way
// (the user's answer 2: no ratios, nothing adjusted without saying). «Descartar
// borrador» is theme_discard_draft(): the draft becomes discarded, never
// deleted, with its THEME_UPDATED (discard_draft).
//
// PR 7e-1: what these writes share with the image writes (the refusals, the
// lock on the draft as reviewed, the audit entry) lives in theme-write.ts;
// the images themselves change only through theme-images.ts.
//
// PR 7f-3: the draft keeps the variant of Glass too, whatever its preset, and
// the primary color is checked against it: with Glass and «Intenso» the rule
// is stricter, here and in the same CHECK.
import "server-only";
import { brandProblems } from "./brand";
import { withGlassVariant } from "./glass-variant";
import { PRESETS } from "./presets";
import type { PublishThemeInput, ResetThemeInput, RestoreThemeVersionInput, SaveThemeDraftInput, ThemeDraftRefInput, ThemeDraftStamp } from "./theme-input";
import {
  audit,
  change,
  lockedDraft,
  publishedForNewDraft,
  retiredByThisPublication,
  t,
  ThemeRefusal,
  type ThemeResult,
  type ThemeScope,
  type ThemeValues,
  write,
} from "./theme-write";

export type { ThemeResult, ThemeScope } from "./theme-write";

/**
 * Saves the preset, the opt-in, the brand values and the Glass variant as the tenant's draft:
 * starts one when the screen had none, with the published version's files
 * (the images change only through theme-images.ts, PR 7e-1, so a save never drops a logo), or
 * changes the one it showed. Nothing is written, or audited, when nothing
 * changed. A brand the preset cannot take is refused before anything is written.
 * PR 7g-3: it answers the draft as it is now, its updated_at included.
 */
export function saveThemeDraft(
  scope: ThemeScope,
  input: SaveThemeDraftInput,
): Promise<ThemeResult<{ draft: ThemeDraftStamp; created: boolean; changed: boolean }>> {
  return write("theme.save_draft", scope, async (tx) => {
    const problems = brandProblems(withGlassVariant(PRESETS[input.presetId], input.glassVariant), input);
    // zod already checked the formats and the font, so a problem is the primary color's contrast.
    if (problems.length > 0) throw new ThemeRefusal(problems.includes("primary") ? t.primaryLow : t.invalidInput);
    const brand = { primary_color: input.primary, secondary_color: input.secondary, font_id: input.font };
    if (input.draft === null) {
      const published = await publishedForNewDraft(tx, scope);
      const after: ThemeValues = {
        preset_id: input.presetId,
        login_brand: input.loginBrand,
        logo_light_file_id: published?.logo_light_file_id ?? null,
        logo_dark_file_id: published?.logo_dark_file_id ?? null,
        login_background_file_id: published?.login_background_file_id ?? null,
        // PR 7e-2a: the published favicon stays, as the logos and the background do.
        favicon_file_id: published?.favicon_file_id ?? null,
        // PR 7f-2: and Glass's background, whatever preset the draft takes.
        glass_background_file_id: published?.glass_background_file_id ?? null,
        glass_variant: input.glassVariant,
        ...brand,
      };
      const [draft] = await tx.$queryRaw<ThemeDraftStamp[]>`
        INSERT INTO public.theme_versions
          (tenant_id, preset_id, login_brand, logo_light_file_id, logo_dark_file_id, login_background_file_id,
           favicon_file_id, glass_background_file_id, glass_variant, primary_color, secondary_color, font_id)
        VALUES (${scope.tenantId}::uuid, ${after.preset_id}, ${after.login_brand}, ${after.logo_light_file_id}::uuid,
          ${after.logo_dark_file_id}::uuid, ${after.login_background_file_id}::uuid, ${after.favicon_file_id}::uuid,
          ${after.glass_background_file_id}::uuid, ${after.glass_variant}, ${after.primary_color}, ${after.secondary_color},
          ${after.font_id})
        RETURNING id::text AS id, version, updated_at::text AS "updatedAt"`;
      await audit(tx, draft.id, { action: "save_draft", version: draft.version, ...change(published ?? null, after) });
      return { draft, created: true, changed: true };
    }
    const draft = await lockedDraft(tx, scope, input.draft);
    if (
      draft.preset_id === input.presetId &&
      draft.login_brand === input.loginBrand &&
      draft.glass_variant === input.glassVariant &&
      draft.primary_color === brand.primary_color &&
      draft.secondary_color === brand.secondary_color &&
      draft.font_id === brand.font_id
    ) {
      return { draft: { id: draft.id, version: draft.version, updatedAt: input.draft.updatedAt }, created: false, changed: false };
    }
    const [saved] = await tx.$queryRaw<ThemeDraftStamp[]>`
      UPDATE public.theme_versions SET preset_id = ${input.presetId}, login_brand = ${input.loginBrand},
        glass_variant = ${input.glassVariant},
        primary_color = ${brand.primary_color}, secondary_color = ${brand.secondary_color}, font_id = ${brand.font_id}
      WHERE tenant_id = ${scope.tenantId}::uuid AND id = ${draft.id}::uuid
      RETURNING id::text AS id, version, updated_at::text AS "updatedAt"`;
    await audit(tx, draft.id, {
      action: "save_draft",
      version: draft.version,
      ...change(draft, { ...draft, preset_id: input.presetId, login_brand: input.loginBrand, glass_variant: input.glassVariant, ...brand }),
    });
    return { draft: saved, created: false, changed: true };
  });
}

/**
 * «Descartar borrador»: the draft as reviewed becomes discarded (theme_discard_draft), with its THEME_UPDATED; it is
 * never deleted, and a new draft may start. The published version does not change.
 */
export function discardThemeDraft(scope: ThemeScope, ref: ThemeDraftRefInput): Promise<ThemeResult<{ version: number }>> {
  return write("theme.discard_draft", scope, async (tx) => {
    const [discarded] = await tx.$queryRaw<{ version: number }[]>`
      SELECT public.theme_discard_draft(${ref.id}::uuid, ${ref.updatedAt}::timestamptz) AS version`;
    return { version: discarded.version };
  });
}

/**
 * Publishes the draft as reviewed and retires the published version, in one transaction (theme_publish). PR 7g-3: when
 * the screen says which version it saw published, retiring any other one undoes it all.
 */
export function publishTheme(scope: ThemeScope, { publishedId, ...ref }: PublishThemeInput): Promise<ThemeResult<{ version: number }>> {
  return write("theme.publish", scope, async (tx) => {
    const [published] = await tx.$queryRaw<{ version: number }[]>`
      SELECT public.theme_publish(${ref.id}::uuid, ${ref.updatedAt}::timestamptz) AS version`;
    if (publishedId !== undefined && (await retiredByThisPublication(tx, scope)) !== publishedId) throw new ThemeRefusal(t.publishedChanged, true);
    return { version: published.version };
  });
}

/** Publishes a copy of a retired version as a new one (theme_restore): the version restored stays as it was, and so does the draft. */
export function restoreThemeVersion(scope: ThemeScope, input: RestoreThemeVersionInput): Promise<ThemeResult<{ version: number }>> {
  return write("theme.restore", scope, async (tx) => {
    const [restored] = await tx.$queryRaw<{ version: number }[]>`
      SELECT public.theme_restore(${input.versionId}::uuid, ${input.publishedId}::uuid) AS version`;
    return { version: restored.version };
  });
}

/** Retires the published version the screen showed, so the tenant uses Clean again (theme_reset); the draft is kept. */
export function resetTheme(scope: ThemeScope, input: ResetThemeInput): Promise<ThemeResult<{ version: number }>> {
  return write("theme.reset", scope, async (tx) => {
    const [retired] = await tx.$queryRaw<{ version: number }[]>`
      SELECT public.theme_reset(${input.publishedId}::uuid) AS version`;
    return { version: retired.version };
  });
}
