"use client";

import { useEffect, useRef, useState, type FormEvent } from "react";
import { messages } from "@/lib/i18n/es-MX";
import { Button } from "@/components/ui/button";
import { BADGE_TONES } from "@/components/ui/badge";
import { Dialog } from "@/components/ui/dialog";
import { InputField, SelectField } from "@/components/ui/field";
import { Table, type Column } from "@/components/ui/table";
import { useToast } from "@/components/ui/toast";
import { labelIn } from "@/lib/picklists/labels";
import type { PicklistRow, PicklistStatus, PicklistValueRow } from "@/lib/picklists/model";
import {
  createValueAction,
  setValueStatusAction,
  updatePicklistAction,
  updateValueAction,
  type PicklistActionResult,
} from "@/app/(protected)/admin-center/picklists/actions";

// D65 (Phase 11, PR 4a): one picklist and its values, with each value's
// label per locale, order, status, validity and parent. Every form is the
// Dialog of D43. A write returns the picklist as saved and the page shows it
// in place (no revalidation, rule of PR 103); the database's guards decide.
// Labels are plain text: React renders them as text, never as HTML.

const p = messages.picklistsPage;
const d = p.detail;
const f = p.form;

interface Props {
  initialPicklist: PicklistRow;
  initialParent: PicklistRow | null;
  /** admin.manage_picklists (edit): without it the picklist is read-only. */
  canEdit: boolean;
}

const es = (value: PicklistValueRow) => labelIn(value.labels, "es-MX", value.externalCode);
const rowActionId = (value: PicklistValueRow) => `picklist-value-${value.id}`;
const byOrder = (a: PicklistValueRow, b: PicklistValueRow) => a.sortOrder - b.sortOrder || a.externalCode.localeCompare(b.externalCode);

type Editing = { kind: "picklist" } | { kind: "new-value" } | { kind: "value"; value: PicklistValueRow } | null;

export default function PicklistDetail({ initialPicklist, initialParent, canEdit }: Props) {
  const [picklist, setPicklist] = useState(initialPicklist);
  const [parent, setParent] = useState(initialParent);
  const [stale, setStale] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [editing, setEditing] = useState<Editing>(null);
  const [deactivating, setDeactivating] = useState<PicklistValueRow | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const focusAfter = useRef<string | null>(null);
  const toast = useToast();
  const name = labelIn(picklist.labels, "es-MX", picklist.code);

  useEffect(() => {
    if (editing || deactivating || busy || !focusAfter.current) return;
    const target = focusAfter.current;
    focusAfter.current = null;
    document.getElementById(target)?.focus();
  }, [editing, deactivating, busy, picklist, stale]);

  /** Shows the picklist as saved, or marks the view stale when it could not be read again. */
  function applySaved(result: Extract<PicklistActionResult, { success: true }>, message: string) {
    setError(null);
    if (result.data.detail) {
      setPicklist(result.data.detail.picklist);
      setParent(result.data.detail.parent);
      setStale(false);
    } else {
      setStale(true);
    }
    toast.success(message);
  }

  async function activate(value: PicklistValueRow) {
    if (busy) return;
    setBusy(value.id);
    setError(null);
    focusAfter.current = rowActionId(value);
    try {
      const result = await setValueStatusAction({ valueId: value.id, status: "active" }, picklist.code);
      if (!result.success) setError(result.error);
      else applySaved(result, p.valueActivated(es(value)));
    } catch {
      setStale(true);
      setError(p.errors.saveError);
    } finally {
      setBusy(null);
    }
  }

  const parentLabel = (value: PicklistValueRow) => {
    if (!value.parentValueId) return p.noParent;
    const parentValue = parent?.values.find((v) => v.id === value.parentValueId);
    return parentValue ? es(parentValue) : (value.parentCode ?? p.noParent);
  };

  const columns: Column<PicklistValueRow>[] = [
    { key: "label", header: d.columns.label, className: "px-6 py-4 font-medium text-fg", cell: (v) => es(v) },
    { key: "labelEn", header: d.columns.labelEn, cell: (v) => v.labels["en-US"] ?? p.noParent },
    { key: "code", header: d.columns.code, cell: (v) => <code className="font-mono text-xs">{v.externalCode}</code> },
    { key: "order", header: d.columns.order, cell: (v) => v.sortOrder },
    {
      key: "status",
      header: d.columns.status,
      cell: (v) => (
        <span className="inline-flex flex-wrap items-center gap-2">
          <span className={`inline-block rounded-full px-2.5 py-0.5 text-xs font-medium ${BADGE_TONES[v.status === "active" ? "success" : "neutral"].className}`}>
            {p.valueStatuses[v.status]}
          </span>
          {v.isLocked && <span className="text-xs text-fg-subtle">{d.locked}</span>}
        </span>
      ),
    },
    { key: "validity", header: d.columns.validity, cell: (v) => d.validity(v.effectiveStart, v.effectiveEnd ?? d.openEnded) },
    ...(picklist.parentPicklistId ? [{ key: "parent", header: d.columns.parent, cell: parentLabel }] : []),
    ...(canEdit && !stale
      ? [
          {
            key: "actions",
            header: d.columns.actions,
            action: true,
            className: "px-6 py-4",
            cell: (v: PicklistValueRow) => (
              <span className="flex flex-wrap gap-2">
                <Button id={rowActionId(v)} variant="secondary" aria-label={d.editValue(es(v))} disabled={busy !== null} onClick={() => setEditing({ kind: "value", value: v })}>
                  {d.editShort}
                </Button>
                {!v.isLocked &&
                  (v.status === "active" ? (
                    <Button variant="ghost" aria-label={d.deactivateValue(es(v))} disabled={busy !== null} onClick={() => setDeactivating(v)}>
                      {d.deactivate}
                    </Button>
                  ) : (
                    <Button variant="ghost" aria-label={d.activateValue(es(v))} loading={busy === v.id} disabled={busy !== null && busy !== v.id} onClick={() => activate(v)}>
                      {d.activate}
                    </Button>
                  ))}
              </span>
            ),
          },
        ]
      : []),
  ];

  return (
    <div className="space-y-6">
      {!canEdit && <p className="rounded-lg border border-line bg-surface px-4 py-2 text-sm text-fg-muted">{p.viewOnly}</p>}
      {stale && (
        <p role="alert" className="rounded-lg border border-warning-line bg-warning-subtle px-4 py-2 text-sm text-warning-fg">
          {p.errors.viewStale}
        </p>
      )}
      {error && (
        <p role="alert" className="rounded-lg border border-danger-line bg-danger-subtle px-4 py-2 text-sm text-danger-fg">
          {error}
        </p>
      )}

      <section className="space-y-4 rounded-xl border border-line bg-surface p-4 md:p-6">
        <dl className="grid gap-4 text-sm sm:grid-cols-2 lg:grid-cols-4">
          <div>
            <dt className="text-fg-subtle">{d.code}</dt>
            <dd className="mt-1 font-mono text-fg">{picklist.code}</dd>
          </div>
          <div>
            <dt className="text-fg-subtle">{d.kind}</dt>
            <dd className="mt-1 text-fg">{picklist.isSystem ? p.kinds.system : p.kinds.customer}</dd>
          </div>
          <div>
            <dt className="text-fg-subtle">{d.status}</dt>
            <dd className="mt-1 text-fg">{p.statuses[picklist.status]}</dd>
          </div>
          <div>
            <dt className="text-fg-subtle">{d.parent}</dt>
            <dd className="mt-1 text-fg">{parent ? labelIn(parent.labels, "es-MX", parent.code) : p.noParent}</dd>
          </div>
        </dl>
        {picklist.isSystem && <p className="text-sm text-fg-muted">{d.systemNote}</p>}
        {canEdit && !stale && (
          <Button id="picklist-edit" variant="secondary" onClick={() => setEditing({ kind: "picklist" })}>
            {d.edit}
          </Button>
        )}
      </section>

      <section aria-labelledby="picklist-values-heading" className="space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h2 id="picklist-values-heading" className="text-lg font-semibold text-fg">
            {d.valuesHeading}
          </h2>
          {canEdit && !stale && (
            <Button id="picklist-add-value" onClick={() => setEditing({ kind: "new-value" })}>
              {d.addValue}
            </Button>
          )}
        </div>
        <div className="rounded-xl border border-line bg-surface">
          <Table caption={d.valuesLabel(name)} columns={columns} rows={[...picklist.values].sort(byOrder)} rowKey={(v) => v.id} empty={d.noValues} />
        </div>
      </section>

      <PicklistDialog
        open={editing?.kind === "picklist"}
        picklist={picklist}
        onClose={() => {
          focusAfter.current = "picklist-edit";
          setEditing(null);
        }}
        onSaved={(result) => {
          focusAfter.current = "picklist-edit";
          setEditing(null);
          applySaved(result, p.updated(name));
        }}
      />
      <ValueDialog
        editing={editing?.kind === "value" ? editing.value : editing?.kind === "new-value" ? "new" : null}
        picklist={picklist}
        parent={parent}
        onClose={() => {
          if (editing?.kind === "value") focusAfter.current = rowActionId(editing.value);
          else focusAfter.current = "picklist-add-value";
          setEditing(null);
        }}
        onSaved={(result, label, created) => {
          focusAfter.current = editing?.kind === "value" ? rowActionId(editing.value) : "picklist-add-value";
          setEditing(null);
          applySaved(result, created ? p.valueCreated(label) : p.valueUpdated(label));
        }}
      />
      <DeactivateValueDialog
        value={deactivating}
        code={picklist.code}
        // Cancelled: the Dialog gives the focus back to the Desactivar button that opened it.
        onClose={() => setDeactivating(null)}
        onSaved={(result, value) => {
          focusAfter.current = rowActionId(value);
          setDeactivating(null);
          applySaved(result, p.valueDeactivated(es(value)));
        }}
      />
    </div>
  );
}

function FormError({ error }: { error: string | null }) {
  if (!error) return null;
  return (
    <p role="alert" className="rounded-lg border border-danger-line bg-danger-subtle px-4 py-2 text-sm text-danger-fg">
      {error}
    </p>
  );
}

function DialogButtons({ saving, submit, onClose }: { saving: boolean; submit: string; onClose: () => void }) {
  return (
    <div className="flex flex-wrap gap-3 pt-1">
      <Button type="submit" className="flex-1" loading={saving}>
        {submit}
      </Button>
      <Button variant="secondary" onClick={onClose} disabled={saving}>
        {messages.common.cancel}
      </Button>
    </div>
  );
}

/** Runs an action from a Dialog: its error stays in the Dialog, an unanswered call reads as an error too. */
function useDialogAction(open: boolean) {
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  useEffect(() => {
    if (open) setError(null);
  }, [open]);
  async function run(call: () => Promise<PicklistActionResult>, onSaved: (result: Extract<PicklistActionResult, { success: true }>) => void) {
    if (saving) return;
    setSaving(true);
    setError(null);
    try {
      const result = await call();
      if (!result.success) setError(result.error);
      else onSaved(result);
    } catch {
      setError(p.errors.saveError);
    } finally {
      setSaving(false);
    }
  }
  return { error, saving, run };
}

function PicklistDialog({
  open,
  picklist,
  onClose,
  onSaved,
}: {
  open: boolean;
  picklist: PicklistRow;
  onClose: () => void;
  onSaved: (result: Extract<PicklistActionResult, { success: true }>) => void;
}) {
  const { error, saving, run } = useDialogAction(open);

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    void run(
      () =>
        updatePicklistAction(
          {
            picklistId: picklist.id,
            labels: { "es-MX": String(data.get("labelEs") ?? ""), "en-US": String(data.get("labelEn") ?? "") },
            status: (data.get("status") as PicklistStatus | null) ?? picklist.status,
          },
          picklist.code,
        ),
      onSaved,
    );
  }

  return (
    <Dialog open={open} onClose={onClose} title={d.edit} busy={saving}>
      <form onSubmit={submit} className="space-y-5" noValidate>
        <InputField name="labelEs" label={f.labelEs} required maxLength={200} defaultValue={picklist.labels["es-MX"] ?? ""} />
        <InputField name="labelEn" label={f.labelEn} maxLength={200} defaultValue={picklist.labels["en-US"] ?? ""} />
        {!picklist.isSystem && (
          <SelectField name="status" label={f.status} defaultValue={picklist.status}>
            <option value="active">{p.statuses.active}</option>
            <option value="inactive">{p.statuses.inactive}</option>
          </SelectField>
        )}
        <FormError error={error} />
        <DialogButtons saving={saving} submit={f.save} onClose={onClose} />
      </form>
    </Dialog>
  );
}

function ValueDialog({
  editing,
  picklist,
  parent,
  onClose,
  onSaved,
}: {
  editing: PicklistValueRow | "new" | null;
  picklist: PicklistRow;
  parent: PicklistRow | null;
  onClose: () => void;
  onSaved: (result: Extract<PicklistActionResult, { success: true }>, label: string, created: boolean) => void;
}) {
  const open = editing !== null;
  const value = editing === "new" ? null : editing;
  const { error, saving, run } = useDialogAction(open);
  const locked = value?.isLocked === true;
  const nextOrder = picklist.values.reduce((max, v) => Math.max(max, v.sortOrder), 0) + 10;
  const today = new Date().toISOString().slice(0, 10);

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    const labelEs = String(data.get("labelEs") ?? "");
    const fields = {
      labels: { "es-MX": labelEs, "en-US": String(data.get("labelEn") ?? "") },
      sortOrder: Number(data.get("sortOrder")),
      effectiveStart: String(data.get("effectiveStart") ?? ""),
      effectiveEnd: String(data.get("effectiveEnd") ?? "") || null,
      parentValueId: picklist.parentPicklistId ? String(data.get("parentValueId") ?? "") || null : null,
    };
    void run(
      () =>
        value
          ? updateValueAction({ valueId: value.id, ...fields }, picklist.code)
          : createValueAction({ picklistId: picklist.id, externalCode: String(data.get("externalCode") ?? ""), ...fields }, picklist.code),
      (result) => onSaved(result, labelEs.trim(), value === null),
    );
  }

  return (
    <Dialog open={open} onClose={onClose} title={value ? d.editValue(es(value)) : d.addValue} busy={saving}>
      <form onSubmit={submit} className="space-y-5" noValidate>
        {locked && <p className="text-sm text-fg-muted">{f.lockedHint}</p>}
        {!value && <InputField name="externalCode" label={f.valueCode} hint={f.valueCodeHint} required autoComplete="off" spellCheck={false} />}
        <InputField name="labelEs" label={f.valueLabelEs} required maxLength={200} defaultValue={value?.labels["es-MX"] ?? ""} />
        <InputField name="labelEn" label={f.valueLabelEn} maxLength={200} defaultValue={value?.labels["en-US"] ?? ""} />
        <InputField name="sortOrder" label={f.order} type="number" inputMode="numeric" min={0} max={100000} step={1} required defaultValue={value?.sortOrder ?? nextOrder} />
        {picklist.parentPicklistId && (
          <SelectField name="parentValueId" label={f.parentValue} required defaultValue={value?.parentValueId ?? ""}>
            <option value="">{f.parentValueChoose}</option>
            {[...(parent?.values ?? [])]
              .sort((a, b) => a.sortOrder - b.sortOrder)
              .map((pv) => (
                <option key={pv.id} value={pv.id}>
                  {es(pv)}
                </option>
              ))}
          </SelectField>
        )}
        {/* A locked value's validity is the system's: it is sent as it is and shown read-only. */}
        <InputField name="effectiveStart" label={f.start} type="date" required readOnly={locked} defaultValue={value?.effectiveStart ?? today} />
        <InputField name="effectiveEnd" label={f.end} hint={f.endHint} type="date" readOnly={locked} defaultValue={value?.effectiveEnd ?? ""} />
        <FormError error={error} />
        <DialogButtons saving={saving} submit={value ? f.save : f.addSubmit} onClose={onClose} />
      </form>
    </Dialog>
  );
}

function DeactivateValueDialog({
  value,
  code,
  onClose,
  onSaved,
}: {
  value: PicklistValueRow | null;
  code: string;
  onClose: () => void;
  onSaved: (result: Extract<PicklistActionResult, { success: true }>, value: PicklistValueRow) => void;
}) {
  const dd = p.deactivateDialog;
  const { error, saving, run } = useDialogAction(value !== null);

  return (
    <Dialog open={value !== null} onClose={onClose} title={value ? dd.title(es(value)) : dd.submit} busy={saving}>
      <div className="space-y-5">
        <p className="text-sm text-fg-muted">{dd.body}</p>
        <FormError error={error} />
        <div className="flex flex-wrap gap-3 pt-1">
          <Button
            variant="danger"
            className="flex-1"
            loading={saving}
            onClick={() => value && void run(() => setValueStatusAction({ valueId: value.id, status: "inactive" }, code), (r) => onSaved(r, value))}
          >
            {dd.submit}
          </Button>
          <Button variant="secondary" onClick={onClose} disabled={saving}>
            {messages.common.cancel}
          </Button>
        </div>
      </div>
    </Dialog>
  );
}
