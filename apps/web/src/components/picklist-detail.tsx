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
import type { PicklistField, PicklistRow, PicklistStatus, PicklistValueRow } from "@/lib/picklists/model";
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
  /** Today in the tenant's time zone (YYYY-MM-DD), from the server (D42): a new value's default start. */
  today: string;
  /** Ids of the values a current record uses (D65, decision 12); null when they could not be read. */
  inUseIds: string[] | null;
}

const es = (value: PicklistValueRow) => labelIn(value.labels, "es-MX", value.externalCode);
const rowActionId = (value: PicklistValueRow) => `picklist-value-${value.id}`;
/** The row's Desactivar or Activar button (one node, renamed): where the focus goes after either, or a cancelled deactivation. */
const statusActionId = (value: PicklistValueRow) => `picklist-value-status-${value.id}`;
const byOrder = (a: PicklistValueRow, b: PicklistValueRow) => a.sortOrder - b.sortOrder || a.externalCode.localeCompare(b.externalCode);

type Editing = { kind: "picklist" } | { kind: "new-value" } | { kind: "value"; value: PicklistValueRow } | null;

export default function PicklistDetail({ initialPicklist, initialParent, canEdit, today, inUseIds }: Props) {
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
  // D66 (PR 5c): an inactive system picklist (event_reason, whose values moved to «Motivo del evento») is read-only,
  // as the database keeps it (picklist.system_inactive); a closed one (ec_event) takes no new values (picklist.values_closed).
  const retired = picklist.isSystem && picklist.status === "inactive";
  const editable = canEdit && !retired;

  useEffect(() => {
    if (editing || deactivating || busy || !focusAfter.current) return;
    const target = focusAfter.current;
    focusAfter.current = null;
    // A stale view hides the actions: the focus goes to the notice that says so, never to the page's body.
    // A control that is gone (a value locked meanwhile) leaves it on the values' heading.
    (document.getElementById(target) ?? document.getElementById("picklist-stale") ?? document.getElementById("picklist-values-heading"))?.focus();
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
    // The same button, now «Desactivar» (the row keeps its key, the value's id).
    focusAfter.current = statusActionId(value);
    try {
      const result = await setValueStatusAction({ valueId: value.id, status: "active" });
      if (!result.success) {
        // A refusal: the focus goes to the message that says why, not back to the button.
        focusAfter.current = "picklist-error";
        setError(result.error);
      } else applySaved(result, p.valueActivated(es(value)));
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
    { key: "label", header: d.columns.label, className: "px-card py-row font-medium text-fg", cell: (v) => es(v) },
    {
      key: "labelEn",
      header: d.columns.labelEn,
      cell: (v) => (v.labels["en-US"] !== undefined ? <span lang="en-US">{v.labels["en-US"]}</span> : d.noLabelEn),
    },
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
    ...(editable && !stale
      ? [
          {
            key: "actions",
            header: d.columns.actions,
            action: true,
            className: "px-card py-row",
            cell: (v: PicklistValueRow) => (
              <span className="flex flex-wrap gap-2">
                <Button id={rowActionId(v)} variant="secondary" aria-label={d.editValue(es(v))} disabled={busy !== null} onClick={() => setEditing({ kind: "value", value: v })}>
                  {d.editShort}
                </Button>
                {!v.isLocked &&
                  (v.status === "active" ? (
                    <Button id={statusActionId(v)} variant="ghost" aria-label={d.deactivateValue(es(v))} disabled={busy !== null} onClick={() => setDeactivating(v)}>
                      {d.deactivate}
                    </Button>
                  ) : (
                    <Button id={statusActionId(v)} variant="ghost" aria-label={d.activateValue(es(v))} loading={busy === v.id} disabled={busy !== null && busy !== v.id} onClick={() => activate(v)}>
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
    <div className="space-y-section">
      {!canEdit && <p data-glass-card className="rounded-lg border border-line bg-surface px-4 py-2 text-sm text-fg-muted">{p.viewOnly}</p>}
      {stale && (
        <p id="picklist-stale" tabIndex={-1} role="alert" className="rounded-lg border border-warning-line bg-warning-subtle px-4 py-2 text-sm text-warning-fg">
          {p.errors.viewStale}
        </p>
      )}
      {error && (
        <p id="picklist-error" tabIndex={-1} role="alert" className="rounded-lg border border-danger-line bg-danger-subtle px-4 py-2 text-sm text-danger-fg">
          {error}
        </p>
      )}

      <section data-glass-card className="space-y-4 rounded-xl border border-line bg-surface p-4 md:p-card">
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
        {picklist.isSystem && <p className="text-sm text-fg-muted">{retired ? d.retiredNote : picklist.valuesClosed ? d.closedNote : d.systemNote}</p>}
        {editable && !stale && (
          <Button id="picklist-edit" variant="secondary" onClick={() => setEditing({ kind: "picklist" })}>
            {d.edit}
          </Button>
        )}
      </section>

      <section aria-labelledby="picklist-values-heading" className="space-y-4">
        <div data-glass-strip className="flex flex-wrap items-center justify-between gap-3">
          <h2 id="picklist-values-heading" tabIndex={-1} className="text-lg font-semibold text-fg">
            {d.valuesHeading}
          </h2>
          {editable && !stale && !picklist.valuesClosed && (
            <Button id="picklist-add-value" onClick={() => setEditing({ kind: "new-value" })}>
              {d.addValue}
            </Button>
          )}
        </div>
        <div data-glass-card className="rounded-xl border border-line bg-surface">
          <Table caption={d.valuesLabel(name)} columns={columns} rows={[...picklist.values].sort(byOrder)} rowKey={(v) => v.id} empty={d.noValues} />
        </div>
      </section>

      <PicklistDialog
        open={editing?.kind === "picklist"}
        picklist={picklist}
        onClose={() => {
          // The native close event calls this again once the Dialog closed: only the first call counts.
          if (editing?.kind !== "picklist") return;
          focusAfter.current = "picklist-edit";
          setEditing(null);
        }}
        onSaved={(result, savedName) => {
          focusAfter.current = "picklist-edit";
          setEditing(null);
          applySaved(result, p.updated(savedName));
        }}
        onLost={() => setStale(true)}
      />
      <ValueDialog
        editing={editing?.kind === "value" ? editing.value : editing?.kind === "new-value" ? "new" : null}
        picklist={picklist}
        parent={parent}
        today={today}
        onClose={() => {
          // The native close event calls this again once the Dialog closed: only the first call counts.
          if (editing?.kind === "value") focusAfter.current = rowActionId(editing.value);
          else if (editing?.kind === "new-value") focusAfter.current = "picklist-add-value";
          else return;
          setEditing(null);
        }}
        onSaved={(result, label, created) => {
          focusAfter.current = editing?.kind === "value" ? rowActionId(editing.value) : "picklist-add-value";
          setEditing(null);
          applySaved(result, created ? p.valueCreated(label) : p.valueUpdated(label));
        }}
        onLost={() => setStale(true)}
      />
      <DeactivateValueDialog
        value={deactivating}
        inUse={deactivating && inUseIds ? inUseIds.includes(deactivating.id) : null}
        // Cancelled: the focus goes back to the Desactivar button that opened it, set here rather than left to
        // the native dialog: when its restore does not happen the focus falls to the body (D65, «Value toggle
        // focus»). Idempotent: the native close event calls this again once the Dialog closed.
        onClose={() => {
          if (!deactivating) return;
          focusAfter.current = statusActionId(deactivating);
          setDeactivating(null);
        }}
        onSaved={(result, value) => {
          // The same button, now «Activar».
          focusAfter.current = statusActionId(value);
          setDeactivating(null);
          applySaved(result, p.valueDeactivated(es(value)));
        }}
        onLost={() => setStale(true)}
      />
    </div>
  );
}

/** A refusal that belongs to no field; one that does is shown under its field instead. */
function FormError({ failure }: { failure: Failure | null }) {
  if (!failure || failure.field) return null;
  return (
    <p data-form-error tabIndex={-1} role="alert" className="rounded-lg border border-danger-line bg-danger-subtle px-4 py-2 text-sm text-danger-fg">
      {failure.error}
    </p>
  );
}

/** The message for one field, when the refusal is that field's. */
const fieldError = (failure: Failure | null, field: PicklistField) => (failure?.field === field ? failure.error : undefined);

type Failure = { error: string; field?: PicklistField };

/**
 * Runs an action from a Dialog. A refusal stays in the Dialog, under its field
 * when it has one, and the focus goes to that field (or to the message), so a
 * keyboard or screen reader user lands on what to fix (WCAG 3.3.1). A call
 * that does not answer may have saved: the view is marked stale (`onLost`).
 */
function useDialogAction(open: boolean, onLost: () => void) {
  const [failure, setFailure] = useState<Failure | null>(null);
  const [saving, setSaving] = useState(false);
  const formRef = useRef<HTMLFormElement & HTMLDivElement>(null);
  useEffect(() => {
    if (open) setFailure(null);
  }, [open]);
  useEffect(() => {
    if (!failure || saving) return;
    const form = formRef.current;
    const field = failure.field ? form?.querySelector<HTMLElement>(`[name="${failure.field}"]`) : null;
    (field ?? form?.querySelector<HTMLElement>("[data-form-error]"))?.focus();
  }, [failure, saving]);
  async function run(call: () => Promise<PicklistActionResult>, onSaved: (result: Extract<PicklistActionResult, { success: true }>) => void) {
    if (saving) return;
    setSaving(true);
    setFailure(null);
    try {
      const result = await call();
      if (!result.success) setFailure(result.field ? { error: result.error, field: result.field } : { error: result.error });
      else onSaved(result);
    } catch {
      onLost();
      setFailure({ error: p.errors.viewStale });
    } finally {
      setSaving(false);
    }
  }
  return { failure, saving, run, formRef };
}

function PicklistDialog({
  open,
  picklist,
  onClose,
  onSaved,
  onLost,
}: {
  open: boolean;
  picklist: PicklistRow;
  onClose: () => void;
  onSaved: (result: Extract<PicklistActionResult, { success: true }>, name: string) => void;
  onLost: () => void;
}) {
  const { failure, saving, run, formRef } = useDialogAction(open, onLost);

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    const labelEs = String(data.get("labelEs") ?? "");
    void run(
      () =>
        updatePicklistAction({
          picklistId: picklist.id,
          labels: { "es-MX": labelEs, "en-US": String(data.get("labelEn") ?? "") },
          status: (data.get("status") as PicklistStatus | null) ?? picklist.status,
        }),
      (result) => onSaved(result, labelEs.trim()),
    );
  }

  return (
    <Dialog open={open} onClose={onClose} title={d.edit} busy={saving}>
      <form ref={formRef} onSubmit={submit} className="space-y-5" noValidate>
        <InputField name="labelEs" label={f.labelEs} required maxLength={200} defaultValue={picklist.labels["es-MX"] ?? ""} error={fieldError(failure, "labelEs")} />
        <InputField name="labelEn" label={f.labelEn} lang="en-US" maxLength={200} defaultValue={picklist.labels["en-US"] ?? ""} error={fieldError(failure, "labelEn")} />
        {!picklist.isSystem && (
          <SelectField name="status" label={f.status} defaultValue={picklist.status}>
            <option value="active">{p.statuses.active}</option>
            <option value="inactive">{p.statuses.inactive}</option>
          </SelectField>
        )}
        <FormError failure={failure} />
        <div className="flex flex-wrap gap-3 pt-1">
          <Button type="submit" className="flex-1" loading={saving}>
            {f.save}
          </Button>
          <Button variant="secondary" onClick={onClose} disabled={saving}>
            {messages.common.cancel}
          </Button>
        </div>
      </form>
    </Dialog>
  );
}

function ValueDialog({
  editing,
  picklist,
  parent,
  today,
  onClose,
  onSaved,
  onLost,
}: {
  editing: PicklistValueRow | "new" | null;
  picklist: PicklistRow;
  parent: PicklistRow | null;
  today: string;
  onClose: () => void;
  onSaved: (result: Extract<PicklistActionResult, { success: true }>, label: string, created: boolean) => void;
  onLost: () => void;
}) {
  const open = editing !== null;
  const value = editing === "new" ? null : editing;
  const { failure, saving, run, formRef } = useDialogAction(open, onLost);
  const locked = value?.isLocked === true;
  const nextOrder = picklist.values.reduce((max, v) => Math.max(max, v.sortOrder), 0) + 10;

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    const labelEs = String(data.get("labelEs") ?? "");
    const fields = {
      labels: { "es-MX": labelEs, "en-US": String(data.get("labelEn") ?? "") },
      // A blank order is NaN, which zod refuses; Number("") would be 0.
      sortOrder: String(data.get("sortOrder") ?? "").trim() === "" ? Number.NaN : Number(data.get("sortOrder")),
      effectiveStart: String(data.get("effectiveStart") ?? ""),
      effectiveEnd: String(data.get("effectiveEnd") ?? "") || null,
      parentValueId: picklist.parentPicklistId ? String(data.get("parentValueId") ?? "") || null : null,
    };
    void run(
      () =>
        value
          ? updateValueAction({ valueId: value.id, ...fields })
          : createValueAction({ picklistId: picklist.id, externalCode: String(data.get("externalCode") ?? ""), ...fields }),
      (result) => onSaved(result, labelEs.trim(), value === null),
    );
  }

  return (
    <Dialog open={open} onClose={onClose} title={value ? d.editValue(es(value)) : d.addValue} busy={saving}>
      <form ref={formRef} onSubmit={submit} className="space-y-5" noValidate>
        {locked && <p className="text-sm text-fg-muted">{f.lockedHint}</p>}
        {!value && (
          <InputField
            name="externalCode"
            label={f.valueCode}
            hint={f.valueCodeHint}
            required
            autoComplete="off"
            spellCheck={false}
            error={fieldError(failure, "externalCode")}
          />
        )}
        <InputField name="labelEs" label={f.valueLabelEs} required maxLength={200} defaultValue={value?.labels["es-MX"] ?? ""} error={fieldError(failure, "labelEs")} />
        <InputField name="labelEn" label={f.valueLabelEn} lang="en-US" maxLength={200} defaultValue={value?.labels["en-US"] ?? ""} error={fieldError(failure, "labelEn")} />
        <InputField
          name="sortOrder"
          label={f.order}
          type="number"
          inputMode="numeric"
          min={0}
          max={100000}
          step={1}
          required
          defaultValue={value?.sortOrder ?? nextOrder}
          error={fieldError(failure, "sortOrder")}
        />
        {picklist.parentPicklistId && (
          <SelectField name="parentValueId" label={f.parentValue} required defaultValue={value?.parentValueId ?? ""} error={fieldError(failure, "parentValueId")}>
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
        <InputField
          name="effectiveStart"
          label={f.start}
          type="date"
          required
          readOnly={locked}
          defaultValue={value?.effectiveStart ?? today}
          error={fieldError(failure, "effectiveStart")}
        />
        <InputField
          name="effectiveEnd"
          label={f.end}
          hint={f.endHint}
          type="date"
          readOnly={locked}
          defaultValue={value?.effectiveEnd ?? ""}
          error={fieldError(failure, "effectiveEnd")}
        />
        <FormError failure={failure} />
        <div className="flex flex-wrap gap-3 pt-1">
          <Button type="submit" className="flex-1" loading={saving}>
            {value ? f.save : f.addSubmit}
          </Button>
          <Button variant="secondary" onClick={onClose} disabled={saving}>
            {messages.common.cancel}
          </Button>
        </div>
      </form>
    </Dialog>
  );
}

function DeactivateValueDialog({
  value,
  inUse,
  onClose,
  onSaved,
  onLost,
}: {
  value: PicklistValueRow | null;
  /** true: a current record uses it, so it is not deactivated; null: unknown, the database decides. */
  inUse: boolean | null;
  onClose: () => void;
  onSaved: (result: Extract<PicklistActionResult, { success: true }>, value: PicklistValueRow) => void;
  onLost: () => void;
}) {
  const dd = p.deactivateDialog;
  const { failure, saving, run, formRef } = useDialogAction(value !== null, onLost);

  return (
    <Dialog open={value !== null} onClose={onClose} title={value ? dd.title(es(value)) : dd.submit} busy={saving}>
      <div ref={formRef} className="space-y-5">
        <p className="text-sm text-fg-muted">{dd.body}</p>
        {inUse !== false && (
          <p id="picklist-value-in-use" className="text-sm text-fg">
            {inUse ? dd.inUse : dd.inUseUnknown}
          </p>
        )}
        <FormError failure={failure} />
        <div className="flex flex-wrap gap-3 pt-1">
          <Button
            variant="danger"
            className="flex-1"
            loading={saving}
            disabled={inUse === true}
            aria-describedby={inUse ? "picklist-value-in-use" : undefined}
            onClick={() => value && void run(() => setValueStatusAction({ valueId: value.id, status: "inactive" }), (r) => onSaved(r, value))}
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
