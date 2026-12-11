// D66 (Phase 11, PR 5g): the notice editor's writes. They run through
// prisma_app with the session's claims and its AAL2 (asSession): the
// policies of 20261220000100 ask admin.manage_notifications (edit) and
// requesting_aal2() for every INSERT and UPDATE, prisma_app holds INSERT and
// UPDATE of the writable columns only, and the guard refuses the rest (a
// published or retired version never changes). A draft's write locks the
// draft the administrator reviewed (only if its updated_at is the one they
// saw) and writes its audit entry, with the old and the new text, in the same
// transaction. Publishing is notification_template_publish() and going back
// to the platform's text notification_template_reset(): each checks the key
// and AAL2 itself and writes its own audit entry. Nothing is deleted: a draft
// is discarded with deleted_at.
import "server-only";
import { safeError } from "@/lib/errors/safe-error";
import { messages } from "@/lib/i18n/es-MX";
import { auditContext, errorText, sqlState, type Tx } from "@/lib/rbp/session-write";
import { asSession, type SessionScope } from "@/lib/workflows/engine";
import type { ResetTemplateInput, SaveTemplateDraftInput, TemplateDraftRef } from "./templates";

const t = messages.notificationTemplates.errors;

/** A session of the tenant that passed AAL2 (the action read it from the claims). */
export type TemplateScope = SessionScope & { aal: "aal2" };

export type TemplateResult<T> = { success: true; data: T } | { success: false; error: string };

export type TemplateAuditAction =
  | "NOTIFICATION_TEMPLATE_DRAFT_CREATED"
  | "NOTIFICATION_TEMPLATE_DRAFT_UPDATED"
  | "NOTIFICATION_TEMPLATE_DRAFT_DISCARDED";

/** A refusal the app itself decides, with the text the person reads. */
class TemplateRefusal extends Error {
  constructor(readonly userMessage: string) {
    super(userMessage);
    this.name = "TemplateRefusal";
  }
}

const GUARD_CODES = [
  "notification.template_draft_changed",
  "notification.template_not_draft",
  "notification.template_not_published",
  "notification.template_published_changed",
  "notification.template_identity_frozen",
  "notification.template_not_allowed",
  "notification.template_aal2_required",
  "notification.no_session",
] as const;

/** What each guard code says to the person; a new code must say something (no silent «no permission»). */
const GUARD_TEXT = {
  "notification.template_draft_changed": t.draftChanged,
  "notification.template_not_draft": t.notDraft,
  "notification.template_not_published": t.notPublished,
  "notification.template_published_changed": t.publishedChanged,
  // An identity column changed: a forged call or a bug, never a person's edit.
  "notification.template_identity_frozen": t.invalidInput,
  // The key, AAL2 or the session, lost since the action checked them.
  "notification.template_not_allowed": t.noPermission,
  "notification.template_aal2_required": t.needsMfa,
  "notification.no_session": t.noSession,
} satisfies Record<(typeof GUARD_CODES)[number], string>;

/** What the person reads for a failed write; every failure is logged with the request id (D27) and its code or SQLSTATE. */
async function templateError(event: string, error: unknown): Promise<string> {
  if (error instanceof TemplateRefusal) return safeError(event, error, error.userMessage);
  const text = errorText(error);
  const code = GUARD_CODES.find((c) => new RegExp(`(^|[^a-z_.])${c.replace(".", "\\.")}\\b`).test(text));
  if (code) return safeError(`${event}.${code}`, error, GUARD_TEXT[code]);
  const state = sqlState(error);
  // notification_templates_one_draft_key: another administrator started a draft of the pair first.
  if (state === "23505") return safeError(`${event}.${state}`, error, t.draftExists);
  // The policies refused: the key or AAL2, lost since the action checked them.
  if (state === "42501") return safeError(`${event}.${state}`, error, t.noPermission);
  // A CHECK: zod checks the same rules, so this is a bug or a forged call.
  if (state === "23514") return safeError(`${event}.${state}`, error, t.invalidInput);
  return safeError(event, error, t.saveError);
}

async function write<T>(event: string, scope: TemplateScope, fn: (tx: Tx) => Promise<T>): Promise<TemplateResult<T>> {
  try {
    return { success: true, data: await asSession(scope, fn) };
  } catch (error) {
    return { success: false, error: await templateError(event, error) };
  }
}

async function audit(tx: Tx, action: TemplateAuditAction, versionId: string, diff: Record<string, unknown>): Promise<void> {
  const { ip, userAgent } = await auditContext();
  // The tenant and the actor are NULL: write_audit_log takes both from the session's claims, never from its caller.
  await tx.$queryRaw`
    SELECT public.write_audit_log(NULL::uuid, NULL::uuid, ${action}, 'notification_template', ${versionId},
      ${JSON.stringify(diff)}::jsonb, ${ip}::inet, ${userAgent}::text)::text AS id`;
}

interface LockedDraft {
  id: string;
  version: number;
  subject: string;
  body: string;
}

/**
 * The live draft the administrator reviewed, locked: of this tenant, event
 * and locale, not discarded, and with the updated_at they saw. Otherwise it
 * changed (another save) or is gone (published or discarded).
 */
async function lockedDraft(tx: Tx, scope: TemplateScope, ref: TemplateDraftRef): Promise<LockedDraft> {
  const rows = await tx.$queryRaw<(LockedDraft & { same: boolean })[]>`
    SELECT t.id::text AS id, t.version, t.subject, t.body, t.updated_at = ${ref.updatedAt}::timestamptz AS same
    FROM public.notification_templates t
    WHERE t.tenant_id = ${scope.tenantId}::uuid AND t.id = ${ref.id}::uuid
      AND t.event_type = ${ref.event} AND t.locale = ${ref.locale}
      AND t.status = 'draft' AND t.deleted_at IS NULL
    FOR UPDATE`;
  const draft = rows[0];
  if (!draft) throw new TemplateRefusal(t.notDraft);
  if (!draft.same) throw new TemplateRefusal(t.draftChanged);
  return { id: draft.id, version: draft.version, subject: draft.subject, body: draft.body };
}

/**
 * Saves the text as the pair's draft: starts one when the editor had none
 * (its audit entry's old text is the published version's, null for the
 * platform's), or changes the one it showed. Nothing is written, or audited,
 * when the text did not change.
 */
export function saveTemplateDraft(
  scope: TemplateScope,
  input: SaveTemplateDraftInput,
): Promise<TemplateResult<{ version: number; created: boolean; changed: boolean }>> {
  return write("notifications.template.save_draft", scope, async (tx) => {
    const pair = { event: input.event, locale: input.locale };
    if (input.draft === null) {
      const published = await tx.$queryRaw<{ subject: string; body: string }[]>`
        SELECT t.subject, t.body FROM public.notification_templates t
        WHERE t.tenant_id = ${scope.tenantId}::uuid AND t.event_type = ${input.event} AND t.locale = ${input.locale}
          AND t.status = 'published'`;
      const [draft] = await tx.$queryRaw<{ id: string; version: number }[]>`
        INSERT INTO public.notification_templates (tenant_id, event_type, locale, subject, body)
        VALUES (${scope.tenantId}::uuid, ${input.event}, ${input.locale}, ${input.subject}, ${input.body})
        RETURNING id::text AS id, version`;
      await audit(tx, "NOTIFICATION_TEMPLATE_DRAFT_CREATED", draft.id, {
        ...pair,
        version: draft.version,
        subject: [published[0]?.subject ?? null, input.subject],
        body: [published[0]?.body ?? null, input.body],
      });
      return { version: draft.version, created: true, changed: true };
    }
    const draft = await lockedDraft(tx, scope, { ...pair, ...input.draft });
    if (draft.subject === input.subject && draft.body === input.body) return { version: draft.version, created: false, changed: false };
    await tx.$executeRaw`
      UPDATE public.notification_templates SET subject = ${input.subject}, body = ${input.body}
      WHERE tenant_id = ${scope.tenantId}::uuid AND id = ${draft.id}::uuid`;
    await audit(tx, "NOTIFICATION_TEMPLATE_DRAFT_UPDATED", draft.id, {
      ...pair,
      version: draft.version,
      subject: [draft.subject, input.subject],
      body: [draft.body, input.body],
    });
    return { version: draft.version, created: false, changed: true };
  });
}

/** Discards the draft (deleted_at, NOTIFICATION_TEMPLATE_DRAFT_DISCARDED with its text); the text that is sent does not change. */
export function discardTemplateDraft(scope: TemplateScope, ref: TemplateDraftRef): Promise<TemplateResult<{ version: number }>> {
  return write("notifications.template.discard_draft", scope, async (tx) => {
    const draft = await lockedDraft(tx, scope, ref);
    await tx.$executeRaw`
      UPDATE public.notification_templates SET deleted_at = now()
      WHERE tenant_id = ${scope.tenantId}::uuid AND id = ${draft.id}::uuid`;
    await audit(tx, "NOTIFICATION_TEMPLATE_DRAFT_DISCARDED", draft.id, {
      event: ref.event,
      locale: ref.locale,
      version: draft.version,
      subject: [draft.subject, null],
      body: [draft.body, null],
    });
    return { version: draft.version };
  });
}

/** Publishes the draft as reviewed and retires the published version, in one transaction (notification_template_publish). */
export function publishTemplateDraft(scope: TemplateScope, ref: TemplateDraftRef): Promise<TemplateResult<{ version: number }>> {
  return write("notifications.template.publish", scope, async (tx) => {
    // The draft must be the pair's the screen showed; notification_template_publish() checks the rest under its locks.
    const own = await tx.$queryRaw<{ found: boolean }[]>`
      SELECT EXISTS (
        SELECT 1 FROM public.notification_templates t
        WHERE t.tenant_id = ${scope.tenantId}::uuid AND t.id = ${ref.id}::uuid
          AND t.event_type = ${ref.event} AND t.locale = ${ref.locale}) AS found`;
    if (!own[0]?.found) throw new TemplateRefusal(t.notDraft);
    const [published] = await tx.$queryRaw<{ version: number }[]>`
      SELECT public.notification_template_publish(${ref.id}::uuid, ${ref.updatedAt}::timestamptz) AS version`;
    return { version: published.version };
  });
}

/** Retires the published version the screen showed, so the platform's text is sent again (notification_template_reset). */
export function resetTemplate(scope: TemplateScope, input: ResetTemplateInput): Promise<TemplateResult<{ version: number }>> {
  return write("notifications.template.reset", scope, async (tx) => {
    const [retired] = await tx.$queryRaw<{ version: number }[]>`
      SELECT public.notification_template_reset(${input.event}, ${input.locale}, ${input.publishedId}::uuid) AS version`;
    return { version: retired.version };
  });
}
