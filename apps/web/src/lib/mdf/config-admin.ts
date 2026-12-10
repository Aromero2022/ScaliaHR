// D66 (Phase 11, PR 5e): «Configurar objetos»'s writes. They run through
// prisma_app with the session's claims and its AAL2 (asSession): the
// policies of 20261218000300 ask admin.manage_object_config (edit) and
// requesting_aal2() for every INSERT and UPDATE, prisma_app holds INSERT and
// UPDATE of the writable columns only, and the guards refuse the rest (a
// published or retired version, a field the platform requires made
// optional). Each write locks the draft the administrator reviewed (only if
// its updated_at is the one they saw), then writes its rows and its audit
// entry in one transaction. Publishing is mdf_config_publish(), which checks
// the key and AAL2 itself, retires the published version and writes
// MDF_CONFIG_PUBLISHED. Nothing is deleted: a draft is discarded with
// deleted_at.
import "server-only";
import { safeError } from "@/lib/errors/safe-error";
import { messages } from "@/lib/i18n/es-MX";
import { auditContext, errorText, sqlState, type Tx } from "@/lib/rbp/session-write";
import { asSession } from "@/lib/workflows/engine";
import type { MdfScope } from "./admin";
import { configFrom, configurableFields, type FieldConfigRow, type FieldSetting, type MdfConfigurableCode, type ObjectConfig } from "./config";
import type { ConfigDraftRef, SaveConfigDraftInput } from "./config-schema";

const t = messages.mdfConfig.errors;

export type ConfigResult<T> = { success: true; data: T } | { success: false; error: string; field?: string };

export type ConfigAuditAction = "MDF_CONFIG_DRAFT_CREATED" | "MDF_CONFIG_DRAFT_UPDATED" | "MDF_CONFIG_DRAFT_DELETED";

/** A refusal the app itself decides, with the text the person reads. */
class ConfigRefusal extends Error {
  constructor(readonly userMessage: string) {
    super(userMessage);
    this.name = "ConfigRefusal";
  }
}

const GUARD_CODES = [
  "mdf.config_draft_changed",
  "mdf.config_not_draft",
  "mdf.config_base_required",
  "mdf.config_not_allowed",
  "mdf.config_aal2_required",
  "mdf.no_session",
] as const;

/** What the person reads for a failed write; every failure is logged with the request id (D27) and its code or SQLSTATE. */
async function configError(event: string, error: unknown): Promise<{ error: string; field?: string }> {
  if (error instanceof ConfigRefusal) return { error: await safeError(event, error, error.userMessage) };
  const text = errorText(error);
  const code = GUARD_CODES.find((c) => new RegExp(`(^|[^a-z_.])${c.replace(".", "\\.")}\\b`).test(text));
  if (code) {
    const logged = `${event}.${code}`;
    switch (code) {
      case "mdf.config_draft_changed":
        return { error: await safeError(logged, error, t.draftChanged) };
      case "mdf.config_not_draft":
        return { error: await safeError(logged, error, t.notDraft) };
      case "mdf.config_base_required": {
        // The DETAIL names the field; zod refuses the same first, so this is a forged call.
        const field = /^DETAIL:\s*(\S+)/m.exec(text)?.[1];
        const message = await safeError(logged, error, t.baseRequired);
        return field ? { error: message, field: `fields.${field}.required` } : { error: message };
      }
      default:
        // The key or AAL2, lost since the action checked them.
        return { error: await safeError(logged, error, t.noPermission) };
    }
  }
  const state = sqlState(error);
  // mdf_config_versions_one_draft_key: another administrator made a draft of the object first.
  if (state === "23505") return { error: await safeError(`${event}.${state}`, error, t.draftExists) };
  // The policies refused: the key or AAL2, lost since the action checked them.
  if (state === "42501") return { error: await safeError(`${event}.${state}`, error, t.noPermission) };
  // A CHECK: zod checks the same bounds, so this is a bug or a forged call.
  if (state === "23514") return { error: await safeError(`${event}.${state}`, error, t.invalidInput) };
  return { error: await safeError(event, error, t.saveError) };
}

async function write<T>(event: string, scope: MdfScope, fn: (tx: Tx) => Promise<T>): Promise<ConfigResult<T>> {
  try {
    return { success: true, data: await asSession(scope, fn) };
  } catch (error) {
    return { success: false, ...(await configError(event, error)) };
  }
}

async function audit(tx: Tx, action: ConfigAuditAction, object: MdfConfigurableCode, versionId: string, diff: Record<string, unknown>): Promise<void> {
  const { ip, userAgent } = await auditContext();
  await tx.$queryRaw`
    SELECT public.write_audit_log(NULL::uuid, NULL::uuid, ${action}, ${object}, ${versionId},
      ${JSON.stringify(diff)}::jsonb, ${ip}::inet, ${userAgent}::text)::text AS id`;
}

/**
 * The tenant's published configuration of an object, read inside a write's own
 * transaction under RLS (every member reads the published version): the
 * version the database's mdf_required_fields_check() applies to the same
 * write. With none published, the platform's rules.
 */
export async function publishedConfigIn(tx: Tx, object: MdfConfigurableCode): Promise<ObjectConfig> {
  const rows = await tx.$queryRaw<(FieldConfigRow & { version: number })[]>`
    SELECT v.version, c.field_code, c.required, c.visible, c.sort_order, c.label_es_mx, c.label_en_us
    FROM public.mdf_config_versions v
    JOIN public.mdf_field_config c ON c.tenant_id = v.tenant_id AND c.version_id = v.id
    WHERE v.tenant_id = public.requesting_tenant_id() AND v.object_code = ${object} AND v.status = 'published'`;
  return configFrom(object, rows[0]?.version ?? null, rows);
}

/**
 * The live draft the administrator reviewed, locked: of this tenant and
 * object, not discarded, and with the updated_at they saw. Otherwise it
 * changed (another save) or is gone (published or discarded).
 */
async function lockedDraft(tx: Tx, scope: MdfScope, ref: ConfigDraftRef): Promise<{ id: string; version: number }> {
  const rows = await tx.$queryRaw<{ id: string; version: number; same: boolean }[]>`
    SELECT v.id::text AS id, v.version, v.updated_at = ${ref.updatedAt}::timestamptz AS same
    FROM public.mdf_config_versions v
    WHERE v.tenant_id = ${scope.tenantId}::uuid AND v.id = ${ref.versionId}::uuid AND v.object_code = ${ref.object}
      AND v.status = 'draft' AND v.deleted_at IS NULL
    FOR UPDATE`;
  const draft = rows[0];
  if (!draft) throw new ConfigRefusal(t.notDraft);
  if (!draft.same) throw new ConfigRefusal(t.draftChanged);
  return { id: draft.id, version: draft.version };
}

/**
 * A new draft of the object, starting from its published version (or the
 * registry's defaults, and the defaults for any field added since).
 */
export function createConfigDraft(scope: MdfScope, object: MdfConfigurableCode): Promise<ConfigResult<{ versionId: string; version: number }>> {
  return write("mdf.config.create_draft", scope, async (tx) => {
    const [draft] = await tx.$queryRaw<{ id: string; version: number }[]>`
      INSERT INTO public.mdf_config_versions (tenant_id, object_code) VALUES (${scope.tenantId}::uuid, ${object})
      RETURNING id::text AS id, version`;
    const published = await tx.$queryRaw<{ version: number }[]>`
      SELECT v.version FROM public.mdf_config_versions v
      WHERE v.tenant_id = ${scope.tenantId}::uuid AND v.object_code = ${object} AND v.status = 'published'`;
    await tx.$executeRaw`
      INSERT INTO public.mdf_field_config (tenant_id, version_id, object_code, field_code, required, visible, sort_order, label_es_mx, label_en_us)
      SELECT c.tenant_id, ${draft.id}::uuid, c.object_code, c.field_code, c.required, c.visible, c.sort_order, c.label_es_mx, c.label_en_us
      FROM public.mdf_field_config c
      JOIN public.mdf_config_versions v ON v.tenant_id = c.tenant_id AND v.id = c.version_id
      WHERE v.tenant_id = ${scope.tenantId}::uuid AND v.object_code = ${object} AND v.status = 'published'`;
    await tx.$executeRaw`
      INSERT INTO public.mdf_field_config (tenant_id, version_id, object_code, field_code, required, visible, sort_order)
      SELECT ${scope.tenantId}::uuid, ${draft.id}::uuid, f.object_code, f.field_code, f.base_required, f.base_visible, f.sort_order
      FROM public.mdf_fields f
      WHERE f.object_code = ${object}
        AND NOT EXISTS (
          SELECT 1 FROM public.mdf_field_config c
          WHERE c.tenant_id = ${scope.tenantId}::uuid AND c.version_id = ${draft.id}::uuid AND c.field_code = f.field_code)`;
    await audit(tx, "MDF_CONFIG_DRAFT_CREATED", object, draft.id, {
      object,
      version: draft.version,
      from_version: published[0]?.version ?? null,
    });
    return { versionId: draft.id, version: draft.version };
  });
}

interface StoredSetting {
  field_code: string;
  required: boolean;
  visible: boolean;
  sort_order: number;
  label_es_mx: string | null;
  label_en_us: string | null;
}

/** What changes in one field, as [before, after] per setting; empty when nothing does. */
function settingChanges(before: StoredSetting | undefined, after: FieldSetting): Record<string, [unknown, unknown]> {
  const pairs: [string, unknown, unknown][] = [
    ["required", before?.required ?? null, after.required],
    ["visible", before?.visible ?? null, after.visible],
    ["sortOrder", before?.sort_order ?? null, after.sortOrder],
    ["labelEs", before?.label_es_mx ?? null, after.labelEs],
    ["labelEn", before?.label_en_us ?? null, after.labelEn],
  ];
  const changes: Record<string, [unknown, unknown]> = {};
  for (const [name, from, to] of pairs) if (before === undefined || from !== to) changes[name] = [from, to];
  return changes;
}

/** Saves the draft's fields that changed; nothing is written, or audited, when none did. */
export function saveConfigDraft(scope: MdfScope, input: SaveConfigDraftInput): Promise<ConfigResult<{ changed: boolean }>> {
  return write("mdf.config.save_draft", scope, async (tx) => {
    const draft = await lockedDraft(tx, scope, input);
    const stored = await tx.$queryRaw<StoredSetting[]>`
      SELECT c.field_code, c.required, c.visible, c.sort_order, c.label_es_mx, c.label_en_us
      FROM public.mdf_field_config c
      WHERE c.tenant_id = ${scope.tenantId}::uuid AND c.version_id = ${draft.id}::uuid`;
    const byField = new Map(stored.map((row) => [row.field_code, row]));
    const changes: Record<string, Record<string, [unknown, unknown]>> = {};
    for (const field of configurableFields(input.object)) {
      const changed = settingChanges(byField.get(field.code), input.fields[field.code]);
      if (Object.keys(changed).length > 0) changes[field.code] = changed;
    }
    if (Object.keys(changes).length === 0) return { changed: false };

    // The draft moves first (its updated_at, under the lock above), then its fields.
    await tx.$executeRaw`
      UPDATE public.mdf_config_versions SET updated_at = now()
      WHERE tenant_id = ${scope.tenantId}::uuid AND id = ${draft.id}::uuid`;
    for (const field of configurableFields(input.object)) {
      if (!changes[field.code]) continue;
      const s = input.fields[field.code];
      if (byField.has(field.code)) {
        await tx.$executeRaw`
          UPDATE public.mdf_field_config
          SET required = ${s.required}, visible = ${s.visible}, sort_order = ${s.sortOrder}, label_es_mx = ${s.labelEs}, label_en_us = ${s.labelEn}
          WHERE tenant_id = ${scope.tenantId}::uuid AND version_id = ${draft.id}::uuid AND field_code = ${field.code}`;
      } else {
        await tx.$executeRaw`
          INSERT INTO public.mdf_field_config (tenant_id, version_id, object_code, field_code, required, visible, sort_order, label_es_mx, label_en_us)
          VALUES (${scope.tenantId}::uuid, ${draft.id}::uuid, ${input.object}, ${field.code}, ${s.required}, ${s.visible}, ${s.sortOrder}, ${s.labelEs}, ${s.labelEn})`;
      }
    }
    await audit(tx, "MDF_CONFIG_DRAFT_UPDATED", input.object, draft.id, { object: input.object, version: draft.version, changes });
    return { changed: true };
  });
}

/** Discards the draft (deleted_at, MDF_CONFIG_DRAFT_DELETED); the published version keeps applying. */
export function discardConfigDraft(scope: MdfScope, ref: ConfigDraftRef): Promise<ConfigResult<{ version: number }>> {
  return write("mdf.config.discard_draft", scope, async (tx) => {
    const draft = await lockedDraft(tx, scope, ref);
    await tx.$executeRaw`
      UPDATE public.mdf_config_versions SET deleted_at = now()
      WHERE tenant_id = ${scope.tenantId}::uuid AND id = ${draft.id}::uuid`;
    await audit(tx, "MDF_CONFIG_DRAFT_DELETED", ref.object, draft.id, { object: ref.object, version: draft.version });
    return { version: draft.version };
  });
}

/** Publishes the draft as reviewed and retires the published version, in one transaction (mdf_config_publish). */
export function publishConfigDraft(scope: MdfScope, ref: ConfigDraftRef): Promise<ConfigResult<{ version: number }>> {
  return write("mdf.config.publish", scope, async (tx) => {
    // The draft must be the object's the screen showed; mdf_config_publish() checks the rest under its locks.
    const own = await tx.$queryRaw<{ found: boolean }[]>`
      SELECT EXISTS (
        SELECT 1 FROM public.mdf_config_versions v
        WHERE v.tenant_id = ${scope.tenantId}::uuid AND v.id = ${ref.versionId}::uuid AND v.object_code = ${ref.object}) AS found`;
    if (!own[0]?.found) throw new ConfigRefusal(t.notDraft);
    const [published] = await tx.$queryRaw<{ version: number }[]>`
      SELECT public.mdf_config_publish(${ref.versionId}::uuid, ${ref.updatedAt}::timestamptz) AS version`;
    return { version: published.version };
  });
}
