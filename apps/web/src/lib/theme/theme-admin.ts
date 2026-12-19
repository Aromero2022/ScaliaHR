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
import "server-only";
import { Prisma } from "@/lib/db/tenant-client";
import { safeError } from "@/lib/errors/safe-error";
import { messages } from "@/lib/i18n/es-MX";
import { auditContext, errorText, sqlState, type Tx } from "@/lib/rbp/session-write";
import { asSession, type SessionScope } from "@/lib/workflows/engine";
import { brandProblems } from "./brand";
import { PRESETS } from "./presets";
import type { ResetThemeInput, RestoreThemeVersionInput, SaveThemeDraftInput, ThemeDraftRefInput } from "./theme-input";

const t = messages.themeManager.errors;

/** A session of the tenant that passed AAL2 (the action read it from the claims). */
export type ThemeScope = SessionScope & { aal: "aal2" };

export type ThemeResult<T> = { success: true; data: T } | { success: false; error: string };

/** A refusal the app itself decides, with the text the person reads. */
class ThemeRefusal extends Error {
  constructor(readonly userMessage: string) {
    super(userMessage);
    this.name = "ThemeRefusal";
  }
}

const GUARD_CODES = [
  "theme.draft_changed",
  "theme.not_draft",
  "theme.published_changed",
  "theme.not_published",
  "theme.not_restorable",
  "theme.file_not_valid",
  "theme.identity_frozen",
  "theme.not_allowed",
  "theme.aal2_required",
  "theme.no_session",
] as const;

/** What each guard code says to the person; a new code must say something (no silent «no permission»). */
const GUARD_TEXT = {
  "theme.draft_changed": t.draftChanged,
  "theme.not_draft": t.notDraft,
  "theme.published_changed": t.publishedChanged,
  "theme.not_published": t.notPublished,
  "theme.not_restorable": t.notRestorable,
  "theme.file_not_valid": t.fileNotValid,
  // An identity column changed: a forged call or a bug, never a person's edit.
  "theme.identity_frozen": t.invalidInput,
  // The key, AAL2 or the session, lost since the action checked them.
  "theme.not_allowed": t.noPermission,
  "theme.aal2_required": t.needsMfa,
  "theme.no_session": t.noSession,
} satisfies Record<(typeof GUARD_CODES)[number], string>;

/** What the person reads for a failed write; every failure is logged with the request id (D27) and its code or SQLSTATE. */
async function themeError(event: string, error: unknown): Promise<string> {
  if (error instanceof ThemeRefusal) return safeError(event, error, error.userMessage);
  const text = errorText(error);
  const code = GUARD_CODES.find((c) => new RegExp(`(^|[^a-z_.])${c.replace(".", "\\.")}\\b`).test(text));
  if (code) return safeError(`${event}.${code}`, error, GUARD_TEXT[code]);
  const state = sqlState(error);
  // theme_versions_one_draft_key: another administrator started the tenant's draft first.
  if (state === "23505") return safeError(`${event}.${state}`, error, t.draftExists);
  // The policies refused: the key or AAL2, lost since the action checked them.
  if (state === "42501") return safeError(`${event}.${state}`, error, t.noPermission);
  // The primary color's contrast: brandProblems() checks it first, so a write that skipped it (or a preset changed under it).
  if (state === "23514" && text.includes("theme_versions_primary_contrast")) {
    return safeError(`${event}.${state}.primary_contrast`, error, t.primaryLow);
  }
  // Another CHECK: zod checks the same lists and formats, so this is a bug or a forged call.
  if (state === "23514") return safeError(`${event}.${state}`, error, t.invalidInput);
  return safeError(event, error, t.saveError);
}

async function write<T>(event: string, scope: ThemeScope, fn: (tx: Tx) => Promise<T>): Promise<ThemeResult<T>> {
  try {
    return { success: true, data: await asSession(scope, fn) };
  } catch (error) {
    return { success: false, error: await themeError(event, error) };
  }
}

interface ThemeValues {
  preset_id: string;
  login_brand: boolean;
  logo_light_file_id: string | null;
  logo_dark_file_id: string | null;
  login_background_file_id: string | null;
  primary_color: string | null;
  secondary_color: string | null;
  font_id: string | null;
}

/** The values a version would be, with Clean for none: the shape theme_audit_change() gives the database's entries. */
function change(before: ThemeValues | null, after: ThemeValues): Record<string, [unknown, unknown]> {
  return {
    preset: [before?.preset_id ?? "clean", after.preset_id],
    login_brand: [before?.login_brand ?? false, after.login_brand],
    logo_light: [before?.logo_light_file_id ?? null, after.logo_light_file_id],
    logo_dark: [before?.logo_dark_file_id ?? null, after.logo_dark_file_id],
    login_background: [before?.login_background_file_id ?? null, after.login_background_file_id],
    primary: [before?.primary_color ?? null, after.primary_color],
    secondary: [before?.secondary_color ?? null, after.secondary_color],
    font: [before?.font_id ?? null, after.font_id],
  };
}

async function audit(tx: Tx, versionId: string, diff: Record<string, unknown>): Promise<void> {
  const { ip, userAgent } = await auditContext();
  // The tenant and the actor are NULL: write_audit_log takes both from the session's claims, never from its caller.
  await tx.$queryRaw`
    SELECT public.write_audit_log(NULL::uuid, NULL::uuid, 'THEME_UPDATED', 'theme_version', ${versionId},
      ${JSON.stringify(diff)}::jsonb, ${ip}::inet, ${userAgent}::text)::text AS id`;
}

const VALUES = Prisma.sql`t.preset_id, t.login_brand, t.logo_light_file_id::text AS logo_light_file_id,
  t.logo_dark_file_id::text AS logo_dark_file_id, t.login_background_file_id::text AS login_background_file_id,
  t.primary_color, t.secondary_color, t.font_id`;

/**
 * Saves the preset, the opt-in and the brand values as the tenant's draft:
 * starts one when the screen had none, with the published version's files
 * (the upload screen comes in PR 7e, so a save never drops a logo), or
 * changes the one it showed. Nothing is written, or audited, when nothing
 * changed. A brand the preset cannot take is refused before anything is written.
 */
export function saveThemeDraft(
  scope: ThemeScope,
  input: SaveThemeDraftInput,
): Promise<ThemeResult<{ version: number; created: boolean; changed: boolean }>> {
  return write("theme.save_draft", scope, async (tx) => {
    const problems = brandProblems(PRESETS[input.presetId], input);
    // zod already checked the formats and the font, so a problem is the primary color's contrast.
    if (problems.length > 0) throw new ThemeRefusal(problems.includes("primary") ? t.primaryLow : t.invalidInput);
    const brand = { primary_color: input.primary, secondary_color: input.secondary, font_id: input.font };
    if (input.draft === null) {
      const [published] = await tx.$queryRaw<ThemeValues[]>`
        SELECT ${VALUES} FROM public.theme_versions t WHERE t.tenant_id = ${scope.tenantId}::uuid AND t.status = 'published'`;
      const after: ThemeValues = {
        preset_id: input.presetId,
        login_brand: input.loginBrand,
        logo_light_file_id: published?.logo_light_file_id ?? null,
        logo_dark_file_id: published?.logo_dark_file_id ?? null,
        login_background_file_id: published?.login_background_file_id ?? null,
        ...brand,
      };
      const [draft] = await tx.$queryRaw<{ id: string; version: number }[]>`
        INSERT INTO public.theme_versions
          (tenant_id, preset_id, login_brand, logo_light_file_id, logo_dark_file_id, login_background_file_id,
           primary_color, secondary_color, font_id)
        VALUES (${scope.tenantId}::uuid, ${after.preset_id}, ${after.login_brand}, ${after.logo_light_file_id}::uuid,
          ${after.logo_dark_file_id}::uuid, ${after.login_background_file_id}::uuid,
          ${after.primary_color}, ${after.secondary_color}, ${after.font_id})
        RETURNING id::text AS id, version`;
      await audit(tx, draft.id, { action: "save_draft", version: draft.version, ...change(published ?? null, after) });
      return { version: draft.version, created: true, changed: true };
    }
    const draft = await lockedDraft(tx, scope, input.draft);
    if (
      draft.preset_id === input.presetId &&
      draft.login_brand === input.loginBrand &&
      draft.primary_color === brand.primary_color &&
      draft.secondary_color === brand.secondary_color &&
      draft.font_id === brand.font_id
    ) {
      return { version: draft.version, created: false, changed: false };
    }
    await tx.$executeRaw`
      UPDATE public.theme_versions SET preset_id = ${input.presetId}, login_brand = ${input.loginBrand},
        primary_color = ${brand.primary_color}, secondary_color = ${brand.secondary_color}, font_id = ${brand.font_id}
      WHERE tenant_id = ${scope.tenantId}::uuid AND id = ${draft.id}::uuid`;
    await audit(tx, draft.id, {
      action: "save_draft",
      version: draft.version,
      ...change(draft, { ...draft, preset_id: input.presetId, login_brand: input.loginBrand, ...brand }),
    });
    return { version: draft.version, created: false, changed: true };
  });
}

/**
 * The draft the administrator reviewed, locked: of this tenant, still a draft
 * and with the updated_at they saw. Otherwise it changed (another save) or is
 * gone (published). FOR UPDATE reads only a row the UPDATE policy lets this
 * session change: none without the key (edit) or AAL2.
 */
async function lockedDraft(tx: Tx, scope: ThemeScope, ref: ThemeDraftRefInput): Promise<ThemeValues & { id: string; version: number }> {
  const rows = await tx.$queryRaw<(ThemeValues & { id: string; version: number; same: boolean })[]>`
    SELECT t.id::text AS id, t.version, ${VALUES}, t.updated_at = ${ref.updatedAt}::timestamptz AS same
    FROM public.theme_versions t
    WHERE t.tenant_id = ${scope.tenantId}::uuid AND t.id = ${ref.id}::uuid AND t.status = 'draft'
    FOR UPDATE`;
  const draft = rows[0];
  if (!draft) throw new ThemeRefusal(t.notDraft);
  if (!draft.same) throw new ThemeRefusal(t.draftChanged);
  const { same: _same, ...values } = draft;
  return values;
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

/** Publishes the draft as reviewed and retires the published version, in one transaction (theme_publish). */
export function publishTheme(scope: ThemeScope, ref: ThemeDraftRefInput): Promise<ThemeResult<{ version: number }>> {
  return write("theme.publish", scope, async (tx) => {
    const [published] = await tx.$queryRaw<{ version: number }[]>`
      SELECT public.theme_publish(${ref.id}::uuid, ${ref.updatedAt}::timestamptz) AS version`;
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
