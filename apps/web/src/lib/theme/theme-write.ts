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
//
// PR 7e-2a (an observation of PR 166): a failed write also carries the HTTP
// status the upload route answers with (writeWithStatus): 409 for a screen out
// of date, 403 when the key, AAL2 or the session was lost since the check, 422
// for a value the database refuses, and 500 only for the server's own fault.
// The Server Actions keep write() and its ThemeResult as they were.
import "server-only";
import { Prisma } from "@/lib/db/tenant-client";
import { safeError } from "@/lib/errors/safe-error";
import { messages } from "@/lib/i18n/es-MX";
import { auditContext, errorText, sqlState, type Tx } from "@/lib/rbp/session-write";
import { asSession, type SessionScope } from "@/lib/workflows/engine";
import { DEFAULT_GLASS_VARIANT } from "./glass-variant";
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

/** The status of a failed write: the screen out of date, the key or AAL2 lost, a value refused, or the server's fault. */
export type ThemeFailureStatus = 403 | 409 | 422 | 500;

interface ThemeFailure {
  error: string;
  stale: boolean;
  status: ThemeFailureStatus;
}

/** The guard codes that mean the key, AAL2 or the session is no longer there: a refusal, never the server's fault. */
const LOST_CODES: ReadonlySet<(typeof GUARD_CODES)[number]> = new Set(["theme.not_allowed", "theme.aal2_required", "theme.no_session"]);

function guardStatus(code: (typeof GUARD_CODES)[number]): ThemeFailureStatus {
  if (STALE_CODES.has(code)) return 409;
  return LOST_CODES.has(code) ? 403 : 422;
}

/** What the person reads for a failed write; every failure is logged with the request id (D27) and its code or SQLSTATE. */
async function themeError(event: string, error: unknown): Promise<ThemeFailure> {
  if (error instanceof ThemeRefusal) {
    return { error: await safeError(event, error, error.userMessage), stale: error.stale, status: error.stale ? 409 : 422 };
  }
  const text = errorText(error);
  const code = GUARD_CODES.find((c) => new RegExp(`(^|[^a-z_.])${c.replace(".", "\\.")}\\b`).test(text));
  if (code) return { error: await safeError(`${event}.${code}`, error, GUARD_TEXT[code]), stale: STALE_CODES.has(code), status: guardStatus(code) };
  const state = sqlState(error);
  // theme_versions_one_draft_key: another administrator started the tenant's draft first.
  if (state === "23505") return { error: await safeError(`${event}.${state}`, error, t.draftExists), stale: true, status: 409 };
  // The policies refused: the key or AAL2, lost since the action checked them.
  if (state === "42501") return { error: await safeError(`${event}.${state}`, error, t.noPermission), stale: false, status: 403 };
  // The primary color's contrast: brandProblems() checks it first, so a write that skipped it (or a preset or a Glass variant changed under it).
  if (state === "23514" && text.includes("theme_versions_primary_contrast")) {
    return { error: await safeError(`${event}.${state}.primary_contrast`, error, t.primaryLow), stale: false, status: 422 };
  }
  // Another CHECK: zod checks the same lists and formats, so this is a bug or a forged call.
  if (state === "23514") return { error: await safeError(`${event}.${state}`, error, t.invalidInput), stale: false, status: 422 };
  return { error: await safeError(event, error, t.saveError), stale: false, status: 500 };
}

/** A write's result with the HTTP status the upload route answers with (200 when it succeeded). */
export interface ThemeWriteAnswer<T> {
  result: ThemeResult<T>;
  status: 200 | ThemeFailureStatus;
}

/** Runs a write in one transaction under the session's claims (asSession); a failure is the text to say, logged, and its status. */
export async function writeWithStatus<T>(event: string, scope: ThemeScope, fn: (tx: Tx) => Promise<T>): Promise<ThemeWriteAnswer<T>> {
  try {
    return { result: { success: true, data: await asSession(scope, fn) }, status: 200 };
  } catch (error) {
    const failure = await themeError(event, error);
    const result: ThemeResult<T> = failure.stale ? { success: false, error: failure.error, stale: true } : { success: false, error: failure.error };
    return { result, status: failure.status };
  }
}

/** Runs a write in one transaction under the session's claims (asSession); a failure is the text to say, logged. */
export async function write<T>(event: string, scope: ThemeScope, fn: (tx: Tx) => Promise<T>): Promise<ThemeResult<T>> {
  return (await writeWithStatus(event, scope, fn)).result;
}

export interface ThemeValues {
  preset_id: string;
  login_brand: boolean;
  logo_light_file_id: string | null;
  logo_dark_file_id: string | null;
  login_background_file_id: string | null;
  favicon_file_id: string | null;
  glass_background_file_id: string | null;
  glass_variant: string;
  primary_color: string | null;
  secondary_color: string | null;
  font_id: string | null;
}

/** The values a version would be, with Clean and «Panel» for none: the shape theme_audit_change() gives the database's entries. */
export function change(before: ThemeValues | null, after: ThemeValues): Record<string, [unknown, unknown]> {
  return {
    preset: [before?.preset_id ?? "clean", after.preset_id],
    login_brand: [before?.login_brand ?? false, after.login_brand],
    logo_light: [before?.logo_light_file_id ?? null, after.logo_light_file_id],
    logo_dark: [before?.logo_dark_file_id ?? null, after.logo_dark_file_id],
    login_background: [before?.login_background_file_id ?? null, after.login_background_file_id],
    favicon: [before?.favicon_file_id ?? null, after.favicon_file_id],
    glass_background: [before?.glass_background_file_id ?? null, after.glass_background_file_id],
    glass_variant: [before?.glass_variant ?? DEFAULT_GLASS_VARIANT, after.glass_variant],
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
  t.favicon_file_id::text AS favicon_file_id, t.glass_background_file_id::text AS glass_background_file_id,
  t.glass_variant, t.primary_color, t.secondary_color, t.font_id`;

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
 * PR 7g-3: the version this transaction's theme_publish() retired, null for none. The guard dates it with now(), the
 * transaction's own time. Read after the publication, which holds the tenant's versions: before it, another person's
 * restore could still come in between.
 */
export async function retiredByThisPublication(tx: Tx, scope: ThemeScope): Promise<string | null> {
  const [retired] = await tx.$queryRaw<{ id: string }[]>`
    SELECT t.id::text AS id FROM public.theme_versions t
    WHERE t.tenant_id = ${scope.tenantId}::uuid AND t.status = 'retired' AND t.retired_at = now()`;
  return retired?.id ?? null;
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
