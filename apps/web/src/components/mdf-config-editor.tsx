"use client";

import { useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { LoadError } from "@/components/ui/load-error";
import { Table, type Column } from "@/components/ui/table";
import { messages } from "@/lib/i18n/es-MX";
import type { FieldSetting, MdfConfigurableCode, ObjectConfig } from "@/lib/mdf/config";
import type { ConfigEditorRead, ConfigVersionView } from "@/lib/mdf/config-read";
import {
  createConfigDraftAction,
  discardConfigDraftAction,
  publishConfigDraftAction,
  saveConfigDraftAction,
  type ConfigActionResult,
} from "@/app/(protected)/admin-center/configure-objects/actions";

// D66 (Phase 11, PR 5e): one object's field configuration. The published
// version is read-only; a change is made in the draft (one per object),
// saved, then published or discarded, each asked in the Dialog of D43. With
// the view level the table shows the draft when there is one, else the
// published version, and nothing changes. A save returns the
// versions as saved, shown in place (no revalidation, rule of PR 103); the
// database's guards decide (a field the platform requires stays required, a
// required field is visible, a published version never changes).

const t = messages.mdfConfig;
const ed = t.editor;
const e = t.errors;

export interface ConfigEditorField {
  code: string;
  platformLabel: string;
  baseRequired: boolean;
  baseVisible: boolean;
}

interface Props {
  object: MdfConfigurableCode;
  objectName: string;
  fields: ConfigEditorField[];
  initial: ConfigEditorRead;
  /** admin.manage_object_config (edit): without it the page is read-only. */
  canEdit: boolean;
  /** An EC element: its order does not change the dialogs of «Tomar acción». */
  element: boolean;
}

/** What the form holds for one field: the labels as typed (empty is the platform's). */
interface Row {
  required: boolean;
  visible: boolean;
  sortOrder: string;
  labelEs: string;
  labelEn: string;
}

function rowsOf(config: ObjectConfig, fields: ConfigEditorField[]): Record<string, Row> {
  return Object.fromEntries(
    fields.map((f) => {
      const s = config.fields[f.code];
      return [
        f.code,
        {
          required: s?.required ?? f.baseRequired,
          visible: s?.visible ?? f.baseVisible,
          sortOrder: String(s?.sortOrder ?? ""),
          labelEs: s?.labelEs ?? "",
          labelEn: s?.labelEn ?? "",
        },
      ];
    }),
  );
}

const STATUS_ID = "config-status";
const ERROR_ID = "config-error";
const CREATE_ID = "config-create-draft";
const SAVE_ID = "config-save-draft";
const LABEL_HINT_ID = "config-label-hint";

/** The props of a field's controls, as the actions name them in `fields.<code>.<prop>`. */
const PROPS = ["labelEs", "labelEn", "required", "visible", "sortOrder"] as const;
type Prop = (typeof PROPS)[number];

function isProp(value: string | undefined): value is Prop {
  return (PROPS as readonly (string | undefined)[]).includes(value);
}

const controlId = (code: string, prop: Prop) => `cfg-${code}-${prop}`;

function controlName(field: ConfigEditorField, prop: Prop): string {
  switch (prop) {
    case "labelEs":
      return ed.labelEsFor(field.platformLabel);
    case "labelEn":
      return ed.labelEnFor(field.platformLabel);
    case "required":
      return ed.requiredFor(field.platformLabel);
    case "visible":
      return ed.visibleFor(field.platformLabel);
    case "sortOrder":
      return ed.orderFor(field.platformLabel);
  }
}

export default function MdfConfigEditor({ object, objectName, fields, initial, canEdit, element }: Props) {
  const [read, setRead] = useState(initial);
  const [rows, setRows] = useState(() => (initial.draft ? rowsOf(initial.draft.config, fields) : {}));
  const [dirty, setDirty] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<{ text: string; field?: string } | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [dialog, setDialog] = useState<"publish" | "discard" | null>(null);
  const statusRef = useRef<HTMLDivElement>(null);
  /** The id of what takes the focus once a write is shown; null: it stays where it is. */
  const focusTarget = useRef<string | null>(null);

  // After a write the focus goes where the user goes on: back to «Guardar borrador» after a save, to the
  // control the action refused, or to the status when the button pressed is gone (creating, publishing,
  // discarding). The live regions announce the outcome wherever the focus is.
  useEffect(() => {
    const id = focusTarget.current;
    if (id === null || dialog || busy) return;
    focusTarget.current = null;
    const target = document.getElementById(id);
    target?.focus();
    if (document.activeElement !== target) statusRef.current?.focus();
  }, [read, notice, error, dialog, busy]);

  /** The control a refusal names (`fields.<code>.<prop>`), if it is one of this object's. */
  function refused(path: string | undefined): { id: string; name: string } | null {
    const parts = path?.split(".") ?? [];
    if (parts.length !== 3 || parts[0] !== "fields") return null;
    const [, code, prop] = parts;
    const field = fields.find((f) => f.code === code);
    if (!field || !isProp(prop)) return null;
    return { id: controlId(field.code, prop), name: controlName(field, prop) };
  }

  function apply(result: ConfigActionResult, after: string): boolean {
    if (!result.success) {
      const control = refused(result.field);
      // The alert names the control, so the refusal is understood without looking for the field.
      setError({ text: control ? `${control.name}: ${result.error}` : result.error, field: control ? result.field : undefined });
      setNotice(null);
      focusTarget.current = control?.id ?? after;
      return false;
    }
    const { editor, message } = result.data;
    if (editor.error) {
      // The write went through but reading it back failed: the page keeps what it showed and says so;
      // a further write on that stale copy is refused by the lock on updated_at until a reload.
      setError({ text: editor.error });
    } else {
      setRead(editor);
      setRows(editor.draft ? rowsOf(editor.draft.config, fields) : {});
      setError(null);
    }
    setDirty(false);
    setNotice(message);
    focusTarget.current = after;
    return true;
  }

  /** Runs a write; `after` is the id of what takes the focus once it is shown. */
  async function run(call: () => Promise<ConfigActionResult>, after: string): Promise<boolean> {
    if (busy) return false;
    setBusy(true);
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
      setBusy(false);
    }
  }

  /** The form as the action takes it; an order that is not a whole number goes as 0, which the action refuses on that field. */
  function settings(): Record<string, FieldSetting> {
    const out: Record<string, FieldSetting> = {};
    for (const f of fields) {
      const r = rows[f.code];
      const order = Number(r.sortOrder);
      out[f.code] = {
        required: r.required,
        visible: r.visible,
        sortOrder: r.sortOrder.trim() !== "" && Number.isInteger(order) ? order : 0,
        labelEs: r.labelEs.trim() === "" ? null : r.labelEs,
        labelEn: r.labelEn.trim() === "" ? null : r.labelEn,
      };
    }
    return out;
  }

  function update(code: string, change: Partial<Row>) {
    setRows((prev) => {
      const next = { ...prev[code], ...change };
      // A required field is visible: checking required checks visible too.
      if (next.required) next.visible = true;
      return { ...prev, [code]: next };
    });
    setDirty(true);
    setNotice(null);
    // Editing the field a refusal named clears that refusal.
    setError((prev) => (prev?.field?.startsWith(`fields.${code}.`) ? null : prev));
  }

  /** The invalid state of one control: aria-invalid, and the alert as its description. */
  function invalid(code: string, prop: Prop): { "aria-invalid"?: true; describedBy?: string } {
    return error?.field === `fields.${code}.${prop}` ? { "aria-invalid": true, describedBy: ERROR_ID } : {};
  }

  const draft: ConfigVersionView | null = read.draft;
  const published: ConfigVersionView | null = read.published;
  const editable = canEdit && draft !== null;

  const columns: Column<ConfigEditorField>[] = [
    {
      key: "field",
      header: ed.columns.field,
      cell: (f) => (
        <span className="font-medium text-fg">
          {f.platformLabel}
          {f.baseRequired && <span className="block text-xs font-normal text-fg-subtle">{ed.baseRequired}</span>}
        </span>
      ),
    },
    {
      key: "labelEs",
      header: ed.columns.labelEs,
      cell: (f) =>
        editable ? (
          <LabelInput field={f} value={rows[f.code].labelEs} locale="es" busy={busy} invalid={invalid(f.code, "labelEs")} onChange={(v) => update(f.code, { labelEs: v })} />
        ) : (
          labelOf(view(f), "es")
        ),
    },
    {
      key: "labelEn",
      header: ed.columns.labelEn,
      cell: (f) =>
        editable ? (
          <LabelInput field={f} value={rows[f.code].labelEn} locale="en" busy={busy} invalid={invalid(f.code, "labelEn")} onChange={(v) => update(f.code, { labelEn: v })} />
        ) : (
          labelOf(view(f), "en")
        ),
    },
    {
      key: "required",
      header: ed.columns.required,
      cell: (f) =>
        editable ? (
          // The label around the box is the 44 px target (D19); the box keeps its own name.
          <label className="inline-flex min-h-11 min-w-11 items-center justify-center">
            <input
              id={controlId(f.code, "required")}
              type="checkbox"
              aria-label={ed.requiredFor(f.platformLabel)}
              aria-invalid={invalid(f.code, "required")["aria-invalid"]}
              aria-describedby={invalid(f.code, "required").describedBy}
              checked={rows[f.code].required}
              disabled={f.baseRequired || busy}
              onChange={(ev) => update(f.code, { required: ev.target.checked })}
              className="size-5 accent-accent"
            />
          </label>
        ) : (
          yesNo(view(f)?.required ?? f.baseRequired)
        ),
    },
    {
      key: "visible",
      header: ed.columns.visible,
      cell: (f) =>
        editable ? (
          <label className="inline-flex min-h-11 min-w-11 items-center justify-center">
            <input
              id={controlId(f.code, "visible")}
              type="checkbox"
              aria-label={ed.visibleFor(f.platformLabel)}
              aria-invalid={invalid(f.code, "visible")["aria-invalid"]}
              aria-describedby={
                [rows[f.code].required ? "config-required-visible" : null, invalid(f.code, "visible").describedBy].filter(Boolean).join(" ") || undefined
              }
              checked={rows[f.code].visible}
              disabled={rows[f.code].required || busy}
              onChange={(ev) => update(f.code, { visible: ev.target.checked })}
              className="size-5 accent-accent"
            />
          </label>
        ) : (
          yesNo(view(f)?.visible ?? f.baseVisible)
        ),
    },
    {
      key: "order",
      header: ed.columns.order,
      cell: (f) =>
        editable ? (
          <input
            id={controlId(f.code, "sortOrder")}
            type="number"
            inputMode="numeric"
            min={1}
            max={10000}
            step={1}
            aria-label={ed.orderFor(f.platformLabel)}
            aria-invalid={invalid(f.code, "sortOrder")["aria-invalid"]}
            aria-describedby={invalid(f.code, "sortOrder").describedBy}
            value={rows[f.code].sortOrder}
            readOnly={busy}
            onChange={(ev) => update(f.code, { sortOrder: ev.target.value })}
            className="w-24 rounded-lg border border-control bg-surface-raised px-3 py-2 text-sm text-fg focus:border-focus focus:ring-1 focus:ring-focus focus:outline-none aria-invalid:border-danger"
          />
        ) : (
          orderOf(view(f))
        ),
    },
  ];

  /** What the read-only table shows: the draft when there is one, else the published version, else the platform's. */
  function view(f: ConfigEditorField): FieldSetting | undefined {
    return (draft ?? published)?.config.fields[f.code];
  }

  return (
    <div className="space-y-section">
      {!canEdit && <p data-glass-card className="rounded-lg border border-line bg-surface px-4 py-2 text-sm text-fg-muted">{t.page.viewOnly}</p>}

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
            <p>{draft ? ed.draftStatus(draft.version) : ed.noDraft}</p>
            <p id="config-required-visible">{ed.requiredIsVisible}</p>
            <p>{ed.hiddenNote}</p>
            {editable && <p id={LABEL_HINT_ID}>{ed.platformLabelHint}</p>}
            {element && <p>{ed.elementOrderNote}</p>}
          </div>

          <div data-glass-strip>
            <Table
              caption={ed.tableCaption(objectName)}
              columns={columns}
              rows={fields}
              rowKey={(f) => f.code}
              empty={ed.noDraft}
            />
          </div>

          {canEdit && (
            <div data-glass-strip className="flex flex-wrap gap-3">
              {draft === null ? (
                <Button id={CREATE_ID} loading={busy} onClick={() => void run(() => createConfigDraftAction({ object }), STATUS_ID)}>
                  {ed.createDraft}
                </Button>
              ) : (
                <>
                  <Button
                    id={SAVE_ID}
                    loading={busy && dialog === null}
                    disabled={busy}
                    onClick={() =>
                      void run(() => saveConfigDraftAction({ object, versionId: draft.id, updatedAt: draft.updatedAt, fields: settings() }), SAVE_ID)
                    }
                  >
                    {ed.save}
                  </Button>
                  {/* Unsaved changes: aria-disabled, not disabled, so the button is still reached and says why it waits. */}
                  <Button
                    variant="secondary"
                    disabled={busy}
                    aria-disabled={dirty || undefined}
                    aria-describedby={dirty ? "config-unsaved" : undefined}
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
                  {dirty && (
                    <p id="config-unsaved" className="basis-full text-sm text-fg-muted">
                      {ed.unsavedBeforePublish}
                    </p>
                  )}
                </>
              )}
            </div>
          )}
        </>
      )}

      {draft && (
        <ConfirmDialog
          kind={dialog}
          objectName={objectName}
          busy={busy}
          onClose={() => setDialog(null)}
          onConfirm={async (kind) => {
            const ref = { object, versionId: draft.id, updatedAt: draft.updatedAt };
            await run(() => (kind === "publish" ? publishConfigDraftAction(ref) : discardConfigDraftAction(ref)), STATUS_ID);
            setDialog(null);
          }}
        />
      )}
    </div>
  );
}

function LabelInput({
  field,
  value,
  locale,
  busy,
  invalid,
  onChange,
}: {
  field: ConfigEditorField;
  value: string;
  locale: "es" | "en";
  /** A write is running: what it sends is already taken, so the text does not change under it. */
  busy: boolean;
  invalid: { "aria-invalid"?: true; describedBy?: string };
  onChange: (value: string) => void;
}) {
  return (
    <input
      id={controlId(field.code, locale === "es" ? "labelEs" : "labelEn")}
      type="text"
      maxLength={120}
      aria-label={locale === "es" ? ed.labelEsFor(field.platformLabel) : ed.labelEnFor(field.platformLabel)}
      aria-invalid={invalid["aria-invalid"]}
      aria-describedby={[LABEL_HINT_ID, invalid.describedBy].filter(Boolean).join(" ")}
      placeholder={locale === "es" ? field.platformLabel : undefined}
      value={value}
      readOnly={busy}
      onChange={(ev) => onChange(ev.target.value)}
      className="w-full min-w-40 rounded-lg border border-control bg-surface-raised px-3 py-2 text-sm text-fg placeholder:text-fg-subtle focus:border-focus focus:ring-1 focus:ring-focus focus:outline-none aria-invalid:border-danger"
    />
  );
}

function labelOf(setting: FieldSetting | undefined, locale: "es" | "en"): string {
  const label = locale === "es" ? setting?.labelEs : setting?.labelEn;
  return label ?? "—";
}

/** The order as the read-only table shows it: «—» when the platform's applies. */
function orderOf(setting: FieldSetting | undefined): string {
  return setting?.sortOrder ? String(setting.sortOrder) : "—";
}

function yesNo(value: boolean): string {
  return value ? ed.yes : ed.no;
}

function ConfirmDialog({
  kind,
  objectName,
  busy,
  onClose,
  onConfirm,
}: {
  kind: "publish" | "discard" | null;
  objectName: string;
  busy: boolean;
  onClose: () => void;
  onConfirm: (kind: "publish" | "discard") => Promise<void>;
}) {
  const d = kind === "discard" ? ed.discardDialog : ed.publishDialog;
  return (
    <Dialog open={kind !== null} onClose={onClose} title={d.title(objectName)} busy={busy}>
      <div className="space-y-5">
        <p className="text-sm text-fg-muted">{d.body}</p>
        <div className="flex flex-wrap gap-3 pt-1">
          <Button variant={kind === "discard" ? "danger" : "primary"} className="flex-1" loading={busy} onClick={() => kind && void onConfirm(kind)}>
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
