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
// the view level the page shows both and changes nothing. A save returns the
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
const CREATE_ID = "config-create-draft";

export default function MdfConfigEditor({ object, objectName, fields, initial, canEdit }: Props) {
  const [read, setRead] = useState(initial);
  const [rows, setRows] = useState(() => (initial.draft ? rowsOf(initial.draft.config, fields) : {}));
  const [dirty, setDirty] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<{ text: string; field?: string } | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [dialog, setDialog] = useState<"publish" | "discard" | null>(null);
  const statusRef = useRef<HTMLDivElement>(null);
  const focusStatus = useRef(false);

  // After a write the focus goes to the status the page announces, so a keyboard or screen reader user hears and starts from it.
  useEffect(() => {
    if (!focusStatus.current || dialog) return;
    focusStatus.current = false;
    statusRef.current?.focus();
  }, [read, notice, error, dialog]);

  function apply(result: ConfigActionResult): boolean {
    if (!result.success) {
      setError({ text: result.error, field: result.field });
      setNotice(null);
      focusStatus.current = true;
      return false;
    }
    setRead(result.data.editor);
    setRows(result.data.editor.draft ? rowsOf(result.data.editor.draft.config, fields) : {});
    setDirty(false);
    setError(result.data.editor.error ? { text: result.data.editor.error } : null);
    setNotice(result.data.message);
    focusStatus.current = true;
    return true;
  }

  async function run(call: () => Promise<ConfigActionResult>): Promise<boolean> {
    if (busy) return false;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      return apply(await call());
    } catch {
      // The action did not answer (network, a new deployment): whether it saved is unknown.
      setError({ text: e.saveError });
      focusStatus.current = true;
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
      cell: (f) => (editable ? <LabelInput field={f} value={rows[f.code].labelEs} locale="es" onChange={(v) => update(f.code, { labelEs: v })} error={error} /> : labelOf(view(f), "es")),
    },
    {
      key: "labelEn",
      header: ed.columns.labelEn,
      cell: (f) => (editable ? <LabelInput field={f} value={rows[f.code].labelEn} locale="en" onChange={(v) => update(f.code, { labelEn: v })} error={error} /> : labelOf(view(f), "en")),
    },
    {
      key: "required",
      header: ed.columns.required,
      cell: (f) =>
        editable ? (
          <input
            type="checkbox"
            aria-label={ed.requiredFor(f.platformLabel)}
            checked={rows[f.code].required}
            disabled={f.baseRequired || busy}
            onChange={(ev) => update(f.code, { required: ev.target.checked })}
            className="size-5 accent-accent"
          />
        ) : (
          yesNo(view(f)?.required ?? f.baseRequired)
        ),
    },
    {
      key: "visible",
      header: ed.columns.visible,
      cell: (f) =>
        editable ? (
          <input
            type="checkbox"
            aria-label={ed.visibleFor(f.platformLabel)}
            aria-describedby={rows[f.code].required ? "config-required-visible" : undefined}
            checked={rows[f.code].visible}
            disabled={rows[f.code].required || busy}
            onChange={(ev) => update(f.code, { visible: ev.target.checked })}
            className="size-5 accent-accent"
          />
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
            type="number"
            inputMode="numeric"
            min={1}
            max={10000}
            step={1}
            aria-label={ed.orderFor(f.platformLabel)}
            aria-invalid={error?.field === `fields.${f.code}.sortOrder` ? true : undefined}
            value={rows[f.code].sortOrder}
            disabled={busy}
            onChange={(ev) => update(f.code, { sortOrder: ev.target.value })}
            className="w-24 rounded-lg border border-control bg-surface-raised px-3 py-2 text-sm text-fg focus:border-focus focus:ring-1 focus:ring-focus focus:outline-none aria-invalid:border-danger"
          />
        ) : (
          String(view(f)?.sortOrder ?? "")
        ),
    },
  ];

  /** What the read-only table shows: the draft when there is one, else the published version, else the platform's. */
  function view(f: ConfigEditorField): FieldSetting | undefined {
    return (draft ?? published)?.config.fields[f.code];
  }

  return (
    <div className="space-y-6">
      {!canEdit && <p className="rounded-lg border border-line bg-surface px-4 py-2 text-sm text-fg-muted">{t.page.viewOnly}</p>}

      {/* Live regions stay in the page and only their text changes, so screen readers announce it (4.1.3). */}
      <div ref={statusRef} id={STATUS_ID} tabIndex={-1} className="space-y-2 focus:outline-none">
        {/* The box's style is on a wrapper: a change of the region's own attributes is a change inside it, and the region would be said twice. */}
        <div className={error ? "rounded-lg border border-danger-line bg-danger-subtle px-4 py-2 text-sm text-danger-fg" : undefined}>
          <div role="alert">{error?.text ?? null}</div>
        </div>
        <div className={notice ? "rounded-lg border border-success-line bg-success-subtle px-4 py-2 text-sm text-success-fg" : undefined}>
          <div role="status">{notice}</div>
        </div>
      </div>

      {initial.error && read === initial ? (
        <LoadError message={initial.error} />
      ) : (
        <>
          <div className="space-y-1 text-sm text-fg-muted">
            <p>{published ? ed.publishedStatus(published.version) : ed.platformStatus}</p>
            <p>{draft ? ed.draftStatus(draft.version) : ed.noDraft}</p>
            <p id="config-required-visible">{ed.requiredIsVisible}</p>
            <p>{ed.hiddenNote}</p>
          </div>

          <Table
            caption={ed.tableCaption(objectName)}
            columns={columns}
            rows={fields}
            rowKey={(f) => f.code}
            empty={ed.noDraft}
          />

          {canEdit && (
            <div className="flex flex-wrap gap-3">
              {draft === null ? (
                <Button id={CREATE_ID} loading={busy} onClick={() => run(() => createConfigDraftAction({ object }))}>
                  {ed.createDraft}
                </Button>
              ) : (
                <>
                  <Button
                    loading={busy && dialog === null}
                    disabled={busy}
                    onClick={() => void run(() => saveConfigDraftAction({ object, versionId: draft.id, updatedAt: draft.updatedAt, fields: settings() }))}
                  >
                    {ed.save}
                  </Button>
                  <Button
                    variant="secondary"
                    disabled={busy || dirty}
                    aria-describedby={dirty ? "config-unsaved" : undefined}
                    onClick={() => setDialog("publish")}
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
            await run(() => (kind === "publish" ? publishConfigDraftAction(ref) : discardConfigDraftAction(ref)));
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
  onChange,
  error,
}: {
  field: ConfigEditorField;
  value: string;
  locale: "es" | "en";
  onChange: (value: string) => void;
  error: { text: string; field?: string } | null;
}) {
  const invalid = error?.field === `fields.${field.code}.${locale === "es" ? "labelEs" : "labelEn"}`;
  return (
    <input
      type="text"
      maxLength={120}
      aria-label={locale === "es" ? ed.labelEsFor(field.platformLabel) : ed.labelEnFor(field.platformLabel)}
      aria-invalid={invalid ? true : undefined}
      placeholder={locale === "es" ? field.platformLabel : undefined}
      value={value}
      onChange={(ev) => onChange(ev.target.value)}
      className="w-full min-w-40 rounded-lg border border-control bg-surface-raised px-3 py-2 text-sm text-fg placeholder:text-fg-subtle focus:border-focus focus:ring-1 focus:ring-focus focus:outline-none aria-invalid:border-danger"
    />
  );
}

function labelOf(setting: FieldSetting | undefined, locale: "es" | "en"): string {
  const label = locale === "es" ? setting?.labelEs : setting?.labelEn;
  return label ?? "—";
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
