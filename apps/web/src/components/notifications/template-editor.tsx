"use client";

import { useEffect, useRef, useState } from "react";
import type { NotificationEvent } from "@scaliahr/email/notification-events";
import { TEMPLATE_LIMITS, type TemplateLocale, type TemplateText } from "@scaliahr/email/notification-templates";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { LoadError } from "@/components/ui/load-error";
import { messages } from "@/lib/i18n/es-MX";
import type { TemplateField } from "@/lib/notifications/templates";
import type { TemplateEditorRead } from "@/lib/notifications/templates-read";
import {
  discardTemplateDraftAction,
  previewTemplateAction,
  publishTemplateDraftAction,
  resetTemplateAction,
  saveTemplateDraftAction,
  type TemplateActionResult,
} from "@/app/(protected)/admin-center/notifications/actions";

// D66 (Phase 11, PR 5g): one notice's text in one locale. The published
// version is read-only; a change is made in the draft (one per event and
// locale), saved, then published or discarded, and «Volver al texto de la
// plataforma» retires the published version; each is asked in the Dialog of
// D43. The preview fills the text on the server with sample data, before or
// after saving. With the view level the fields are read-only and only the
// preview runs. A write returns the versions as saved, shown in place (no
// revalidation, rule of PR 103).

const t = messages.notificationTemplates;
const ed = t.editor;
const e = t.errors;

interface Props {
  event: NotificationEvent;
  locale: TemplateLocale;
  eventName: string;
  /** The platform's text for this event and locale: what is sent with no published version. */
  platform: TemplateText;
  initial: TemplateEditorRead;
  /** admin.manage_notifications (edit): without it the page is read-only. */
  canEdit: boolean;
  /** The notice nobody can turn off (workflow.assigned). */
  critical: boolean;
}

type DialogKind = "publish" | "discard" | "reset";

const STATUS_ID = "template-status";
const ERROR_ID = "template-error";
const SAVE_ID = "template-save";
const PREVIEW_ID = "template-preview";
const PREVIEW_HEADING_ID = "template-preview-heading";
const FIELD_ID: Record<TemplateField, string> = { subject: "template-subject", body: "template-body" };
const HINT_ID: Record<TemplateField, string> = { subject: "template-subject-hint", body: "template-body-hint" };

/** The text the fields start from: the draft, else the published version, else the platform's. */
function textOf(read: TemplateEditorRead, platform: TemplateText): TemplateText {
  const version = read.draft ?? read.published;
  return version ? { subject: version.subject, body: version.body } : platform;
}

export default function TemplateEditor({ event, locale, eventName, platform, initial, canEdit, critical }: Props) {
  const [read, setRead] = useState(initial);
  const [text, setText] = useState(() => textOf(initial, platform));
  const [dirty, setDirty] = useState(false);
  /** The id of the button whose call is running; null: none. */
  const [pending, setPending] = useState<string | null>(null);
  const busy = pending !== null;
  const [error, setError] = useState<{ text: string; field?: TemplateField } | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [preview, setPreview] = useState<{ title: string; body: string } | null>(null);
  const [dialog, setDialog] = useState<DialogKind | null>(null);
  const statusRef = useRef<HTMLDivElement>(null);
  /** The id of what takes the focus once a result is shown; null: it stays where it is. */
  const focusTarget = useRef<string | null>(null);

  // After a write the focus goes where the user goes on: back to the button pressed, to the field the
  // action refused, to the preview once it is shown, or to the status when the button pressed is gone
  // (publishing, discarding, going back). The live regions announce the outcome wherever the focus is.
  useEffect(() => {
    const id = focusTarget.current;
    if (id === null || dialog || busy) return;
    focusTarget.current = null;
    const target = document.getElementById(id);
    target?.focus();
    if (document.activeElement !== target) statusRef.current?.focus();
  }, [read, notice, error, preview, dialog, busy]);

  function refused(field: TemplateField | undefined): string {
    return field ? FIELD_ID[field] : STATUS_ID;
  }

  function apply(result: TemplateActionResult, after: string): boolean {
    if (!result.success) {
      // The alert names the field, so the refusal is understood without looking for it.
      const name = result.field === "subject" ? ed.subject : result.field === "body" ? ed.body : null;
      setError({ text: name ? `${name}: ${result.error}` : result.error, field: result.field });
      focusTarget.current = result.field ? refused(result.field) : after;
      return false;
    }
    const { editor, message } = result.data;
    if (editor.error) {
      // The write went through but reading it back failed: the notice says what was done, the alert asks
      // for a reload (rereadFailed), and a further write on this stale copy is refused by the lock on
      // updated_at until then.
      setError({ text: editor.error });
    } else {
      setRead(editor);
      setText(textOf(editor, platform));
      setPreview(null);
      setDirty(false);
    }
    setNotice(message);
    focusTarget.current = after;
    return true;
  }

  /** Runs a write; `after` is the id of what takes the focus once it is shown. */
  async function run(call: () => Promise<TemplateActionResult>, after: string): Promise<boolean> {
    if (busy) return false;
    setPending(after);
    setError(null);
    setNotice(null);
    try {
      return apply(await call(), after);
    } catch {
      // The action did not answer (network, a new deployment): whether it saved is unknown.
      setError({ text: e.saveError });
      focusTarget.current = after;
      return false;
    } finally {
      setPending(null);
    }
  }

  async function showPreview() {
    if (busy) return;
    setPending(PREVIEW_ID);
    setError(null);
    setNotice(null);
    try {
      const result = await previewTemplateAction({ event, locale, subject: text.subject, body: text.body });
      if (result.success) {
        setPreview(result.data);
        focusTarget.current = PREVIEW_HEADING_ID;
      } else {
        const name = result.field === "subject" ? ed.subject : result.field === "body" ? ed.body : null;
        setPreview(null);
        setError({ text: name ? `${name}: ${result.error}` : result.error, field: result.field });
        focusTarget.current = result.field ? refused(result.field) : PREVIEW_ID;
      }
    } catch {
      setError({ text: e.previewError });
      focusTarget.current = PREVIEW_ID;
    } finally {
      setPending(null);
    }
  }

  function update(field: TemplateField, value: string) {
    setText((prev) => ({ ...prev, [field]: value }));
    setDirty(true);
    setNotice(null);
    // The preview showed the text as it was.
    setPreview(null);
    // Editing the field a refusal named clears that refusal.
    setError((prev) => (prev?.field === field ? null : prev));
  }

  /** aria-describedby of a field: its hint, and the alert when the alert is about it. */
  function describedBy(field: TemplateField): string {
    return error?.field === field ? `${HINT_ID[field]} ${ERROR_ID}` : HINT_ID[field];
  }

  const draft = read.draft;
  const published = read.published;
  const readOnly = !canEdit || busy;

  return (
    <div className="space-y-section">
      {!canEdit && <p data-glass-card className="rounded-lg border border-line bg-surface px-4 py-2 text-sm text-fg-muted">{ed.readOnly}</p>}

      {/* Live regions stay in the page and only their text changes, so screen readers announce it (4.1.3). */}
      <div ref={statusRef} id={STATUS_ID} tabIndex={-1} className="space-y-2 focus:outline-none">
        {/* The box's style is on a wrapper: a change of the region's own attributes is a change inside it, and the region would be said twice. */}
        <div className={error ? "rounded-lg border border-danger-line bg-danger-subtle px-4 py-2 text-sm text-danger-fg" : undefined}>
          {/* Not atomic: a message is added whole, and clearing one before the next write is not said as an empty announcement. */}
          <div id={ERROR_ID} role="alert" aria-atomic="false">
            {error?.text ?? null}
          </div>
        </div>
        <div className={notice ? "rounded-lg border border-success-line bg-success-subtle px-4 py-2 text-sm text-success-fg" : undefined}>
          <div role="status" aria-atomic="false">
            {notice}
          </div>
        </div>
      </div>

      {initial.error && read === initial ? (
        <LoadError message={initial.error} />
      ) : (
        <>
          <div data-glass-strip className="space-y-1 text-sm text-fg-muted">
            <p>{published ? ed.publishedStatus(published.version) : ed.platformStatus}</p>
            {draft && <p>{ed.draftStatus(draft.version)}</p>}
            {critical && <p>{ed.critical}</p>}
          </div>

          <div data-glass-strip className="space-y-5">
            <div>
              <label htmlFor={FIELD_ID.subject} className="mb-2 block text-sm font-medium text-fg-muted">
                {ed.subject}
              </label>
              <input
                id={FIELD_ID.subject}
                type="text"
                lang={locale}
                maxLength={TEMPLATE_LIMITS.subjectMax}
                value={text.subject}
                readOnly={readOnly}
                aria-invalid={error?.field === "subject" || undefined}
                aria-describedby={describedBy("subject")}
                onChange={(ev) => update("subject", ev.target.value)}
                className="w-full rounded-lg border border-control bg-surface-raised px-3 py-2.5 text-sm text-fg focus:border-focus focus:ring-1 focus:ring-focus focus:outline-none aria-invalid:border-danger"
              />
              <p id={HINT_ID.subject} className="mt-1 text-xs text-fg-subtle">
                {ed.subjectHint}
              </p>
            </div>
            <div>
              <label htmlFor={FIELD_ID.body} className="mb-2 block text-sm font-medium text-fg-muted">
                {ed.body}
              </label>
              <textarea
                id={FIELD_ID.body}
                rows={8}
                lang={locale}
                maxLength={TEMPLATE_LIMITS.bodyMax}
                value={text.body}
                readOnly={readOnly}
                aria-invalid={error?.field === "body" || undefined}
                aria-describedby={describedBy("body")}
                onChange={(ev) => update("body", ev.target.value)}
                className="w-full rounded-lg border border-control bg-surface-raised px-3 py-2.5 text-sm text-fg focus:border-focus focus:ring-1 focus:ring-focus focus:outline-none aria-invalid:border-danger"
              />
              <p id={HINT_ID.body} className="mt-1 text-xs text-fg-subtle">
                {ed.bodyHint}
              </p>
            </div>
          </div>

          <section aria-labelledby="template-placeholders" data-glass-strip className="space-y-2">
            <h2 id="template-placeholders" className="text-base font-semibold text-fg">
              {ed.placeholdersHeading}
            </h2>
            <dl className="space-y-1 text-sm">
              {(["empresa", "workflow", "liga"] as const).map((name) => (
                <div key={name} className="flex flex-wrap gap-x-2">
                  <dt className="font-mono text-fg">{`{{${name}}}`}</dt>
                  <dd className="text-fg-muted">{ed.placeholders[name]}</dd>
                </div>
              ))}
            </dl>
          </section>

          <div data-glass-strip className="flex flex-wrap gap-3">
            <Button id={PREVIEW_ID} variant="secondary" loading={pending === PREVIEW_ID} disabled={busy} onClick={() => void showPreview()}>
              {ed.preview}
            </Button>
            {canEdit && (
              <>
                <Button
                  id={SAVE_ID}
                  loading={pending === SAVE_ID}
                  disabled={busy}
                  onClick={() =>
                    void run(
                      () =>
                        saveTemplateDraftAction({
                          event,
                          locale,
                          subject: text.subject,
                          body: text.body,
                          draft: draft ? { id: draft.id, updatedAt: draft.updatedAt } : null,
                        }),
                      SAVE_ID,
                    )
                  }
                >
                  {ed.save}
                </Button>
                {draft && (
                  <>
                    {/* Unsaved changes: aria-disabled, not disabled, so the button is still reached and says why it waits. */}
                    <Button
                      variant="secondary"
                      disabled={busy}
                      aria-disabled={dirty || undefined}
                      aria-describedby={dirty ? "template-unsaved" : undefined}
                      className="aria-disabled:cursor-not-allowed aria-disabled:opacity-50 aria-disabled:hover:bg-surface"
                      onClick={() => {
                        if (!dirty) setDialog("publish");
                      }}
                    >
                      {ed.publish}
                    </Button>
                    <Button variant="secondary" disabled={busy} onClick={() => setDialog("discard")}>
                      {ed.discard}
                    </Button>
                  </>
                )}
                {published && (
                  <Button variant="secondary" disabled={busy} onClick={() => setDialog("reset")}>
                    {ed.reset}
                  </Button>
                )}
                {draft && dirty && (
                  <p id="template-unsaved" className="basis-full text-sm text-fg-muted">
                    {ed.unsavedBeforePublish}
                  </p>
                )}
              </>
            )}
          </div>

          {preview && (
            <section aria-labelledby={PREVIEW_HEADING_ID} data-glass-card className="space-y-3 rounded-xl border border-line bg-surface p-4">
              <h2 id={PREVIEW_HEADING_ID} tabIndex={-1} className="text-base font-semibold text-fg focus:outline-none">
                {ed.previewHeading}
              </h2>
              <p className="text-sm text-fg-muted">{ed.previewNote}</p>
              <dl className="space-y-2 text-sm">
                <dt className="font-medium text-fg-muted">{ed.previewSubject}</dt>
                <dd lang={locale} className="break-words text-fg">
                  {preview.title}
                </dd>
                <dt className="font-medium text-fg-muted">{ed.previewBody}</dt>
                <dd lang={locale} className="whitespace-pre-wrap break-words text-fg">
                  {preview.body}
                </dd>
              </dl>
            </section>
          )}
        </>
      )}

      <ConfirmDialog
        kind={dialog}
        eventName={eventName}
        busy={busy}
        onClose={() => setDialog(null)}
        onConfirm={async (kind) => {
          if (kind === "reset") {
            if (published) await run(() => resetTemplateAction({ event, locale, publishedId: published.id }), STATUS_ID);
          } else if (draft) {
            const ref = { event, locale, id: draft.id, updatedAt: draft.updatedAt };
            await run(() => (kind === "publish" ? publishTemplateDraftAction(ref) : discardTemplateDraftAction(ref)), STATUS_ID);
          }
          setDialog(null);
        }}
      />
    </div>
  );
}

function ConfirmDialog({
  kind,
  eventName,
  busy,
  onClose,
  onConfirm,
}: {
  kind: DialogKind | null;
  eventName: string;
  busy: boolean;
  onClose: () => void;
  onConfirm: (kind: DialogKind) => Promise<void>;
}) {
  const d = kind === "discard" ? ed.discardDialog : kind === "reset" ? ed.resetDialog : ed.publishDialog;
  return (
    <Dialog open={kind !== null} onClose={onClose} title={d.title(eventName)} busy={busy}>
      <div className="space-y-5">
        <p className="text-sm text-fg-muted">{d.body}</p>
        <div className="flex flex-wrap gap-3 pt-1">
          <Button variant={kind === "publish" ? "primary" : "danger"} className="flex-1" loading={busy} onClick={() => kind && void onConfirm(kind)}>
            {d.submit}
          </Button>
          <Button variant="secondary" onClick={onClose} disabled={busy}>
            {ed.cancel}
          </Button>
        </div>
      </div>
    </Dialog>
  );
}
