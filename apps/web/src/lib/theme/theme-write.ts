// D18 (Phase 11, PR 7e-1): what the writes of «Tema» share. Moved here from
// theme-admin.ts (what they do is unchanged but for `stale`, below), so that the image writes of
// theme-images.ts (the upload route and «Quitar») use the same refusals, the
// same lock on the draft as reviewed and the same THEME_UPDATED entry, while
// theme-admin.ts, with the database's publish, restore, reset and discard,
// stays imported by «Tema»'s Server Actions alone (theme-paths.test.ts).
// Only theme-admin.ts, theme-images.ts and theme-authorize.ts (its scope's
// type) import this module.
//
// PR 7e-1 (the user's answer 4 and the editor's pending item on conflicts): a
// refusal because the screen is out of date (another save, a publication, a
// draft started by someone else) says so with `stale`, so the editor offers to
// load the theme as it is now instead of letting the person try again with
// what it shows.
import "server-only";
import { Prisma } from "@/lib/db/tenant-client";
import { safeError } from "@/lib/errors/safe-error";
import { messages } from "@/lib/i18n/es-MX";
import { auditContext, errorText, sqlState, type Tx } from "@/lib/rbp/session-write";
import { asSession, type SessionScope } from "@/lib/workflows/engine";
import type { ThemeDraftRefInput } from "./theme-input";

export const t = messages.themeManager.errors;

/** A session of the tenant that passed AAL2 (the action read it from the claims). */
export type ThemeScope = SessionScope & { aal: "aal2" };

/** A failure says whether the screen was out of date (`stale`): then it offers to load the theme as it is now. */
export type ThemeResult<T> = { success: true; data: T } | { success: false; error: string; stale?: true };

/** A refusal the app itself decides, with the text the person reads. */
export class ThemeRefusal extends Error {
  constructor(
    readonly userMessage: string,
    readonly stale = false,
  ) {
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
  // PR 7e-1: a file another version now names; theme-images.ts checks first, so only a race reaches it.
  "storage.file_in_use",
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
  "storage.file_in_use": t.draftChanged,
} satisfies Record<(typeof GUARD_CODES)[number], string>;

/** The guard codes that mean the screen showed a version that is no longer as it was. */
const STALE_CODES: ReadonlySet<(typeof GUARD_CODES)[number]> = new Set([
  "theme.draft_changed",
  "theme.not_draft",
  "theme.published_changed",
  "theme.not_published",
  "storage.file_in_use",
]);

interface ThemeFailure {
  error: string;
  stale: boolean;
}

/** What the person reads for a failed write; every failure is logged with the request id (D27) and its code or SQLSTATE. */
async function themeError(event: string, error: unknown): Promise<ThemeFailure> {
  if (error instanceof ThemeRefusal) return { error: await safeError(event, error, error.userMessage), stale: error.stale };
  const text = errorText(error);
  const code = GUARD_CODES.find((c) => new RegExp(`(^|[^a-z_.])${c.replace(".", "\\.")}\\b`).test(text));
  if (code) return { error: await safeError(`${event}.${code}`, error, GUARD_TEXT[code]), stale: STALE_CODES.has(code) };
  const state = sqlState(error);
  // theme_versions_one_draft_key: another administrator started the tenant's draft first.
  if (state === "23505") return { error: await safeError(`${event}.${state}`, error, t.draftExists), stale: true };
  // The policies refused: the key or AAL2, lost since the action checked them.
  if (state === "42501") return { error: await safeError(`${event}.${state}`, error, t.noPermission), stale: false };
  // The primary color's contrast: brandProblems() checks it first, so a write that skipped it (or a preset changed under it).
  if (state === "23514" && text.includes("theme_versions_primary_contrast")) {
    return { error: await safeError(`${event}.${state}.primary_contrast`, error, t.primaryLow), stale: false };
  }
  // Another CHECK: zod checks the same lists and formats, so this is a bug or a forged call.
  if (state === "23514") return { error: await safeError(`${event}.${state}`, error, t.invalidInput), stale: false };
  return { error: await safeError(event, error, t.saveError), stale: false };
}

/** Runs a write in one transaction under the session's claims (asSession); a failure is the text to say, logged. */
export async function write<T>(event: string, scope: ThemeScope, fn: (tx: Tx) => Promise<T>): Promise<ThemeResult<T>> {
  try {
    return { success: true, data: await asSession(scope, fn) };
  } catch (error) {
    const failure = await themeError(event, error);
    return failure.stale ? { success: false, error: failure.error, stale: true } : { success: false, error: failure.error };
  }
}

export interface ThemeValues {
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
export function change(before: ThemeValues | null, after: ThemeValues): Record<string, [unknown, unknown]> {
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

export async function audit(tx: Tx, versionId: string, diff: Record<string, unknown>): Promise<void> {
  const { ip, userAgent } = await auditContext();
  // The tenant and the actor are NULL: write_audit_log takes both from the session's claims, never from its caller.
  await tx.$queryRaw`
    SELECT public.write_audit_log(NULL::uuid, NULL::uuid, 'THEME_UPDATED', 'theme_version', ${versionId},
      ${JSON.stringify(diff)}::jsonb, ${ip}::inet, ${userAgent}::text)::text AS id`;
}

export const VALUES = Prisma.sql`t.preset_id, t.login_brand, t.logo_light_file_id::text AS logo_light_file_id,
  t.logo_dark_file_id::text AS logo_dark_file_id, t.login_background_file_id::text AS login_background_file_id,
  t.primary_color, t.secondary_color, t.font_id`;

/**
 * The published version a new draft starts from (PR 7e-1). The tenant's
 * version lock (theme_version_guard takes it on every insert, theme_restore
 * with its copy) is taken first, so a draft is never made from a version that
 * a restore retired meanwhile: once published it would undo the restore.
 */
export async function publishedForNewDraft(tx: Tx, scope: ThemeScope): Promise<ThemeValues | null> {
  await tx.$queryRaw`
    SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('theme_versions:' || ${scope.tenantId}::uuid::text, 0))::text AS locked`;
  const [published] = await tx.$queryRaw<ThemeValues[]>`
    SELECT ${VALUES} FROM public.theme_versions t WHERE t.tenant_id = ${scope.tenantId}::uuid AND t.status = 'published'`;
  return published ?? null;
}

/**
 * The draft the administrator reviewed, locked: of this tenant, still a draft
 * and with the updated_at they saw. Otherwise it changed (another save) or is
 * gone (published). FOR UPDATE reads only a row the UPDATE policy lets this
 * session change: none without the key (edit) or AAL2.
 */
export async function lockedDraft(tx: Tx, scope: ThemeScope, ref: ThemeDraftRefInput): Promise<ThemeValues & { id: string; version: number }> {
  const rows = await tx.$queryRaw<(ThemeValues & { id: string; version: number; same: boolean })[]>`
    SELECT t.id::text AS id, t.version, ${VALUES}, t.updated_at = ${ref.updatedAt}::timestamptz AS same
    FROM public.theme_versions t
    WHERE t.tenant_id = ${scope.tenantId}::uuid AND t.id = ${ref.id}::uuid AND t.status = 'draft'
    FOR UPDATE`;
  const draft = rows[0];
  if (!draft) throw new ThemeRefusal(t.notDraft, true);
  if (!draft.same) throw new ThemeRefusal(t.draftChanged, true);
  const { same: _same, ...values } = draft;
  return values;
}
