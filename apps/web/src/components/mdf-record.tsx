"use client";

import { useEffect, useRef, useState, type FormEvent } from "react";
import { messages } from "@/lib/i18n/es-MX";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { InputField } from "@/components/ui/field";
import { useToast } from "@/components/ui/toast";
import type { MdfField, MdfObjectCode } from "@/lib/mdf/registry";
import type { MdfRecordView } from "@/lib/mdf/admin-view";
import { endMdfRecordValidityAction, setMdfRecordStatusAction } from "@/app/(protected)/admin-center/manage-data/actions";
import { FormError, RecordDialog, fieldLabel, shownFields, useDialogAction, type MdfFormOptions, type MdfSaved } from "@/components/mdf-form";
import { MdfStatusBadges } from "@/components/mdf-list";

// D66 (Phase 11, PR 5b): one record of «Gestionar datos»: its code, status,
// validity, names and fields, with «Editar», «Terminar vigencia» and
// «Desactivar» / «Activar». A record is never deleted (D46). A write returns
// the record as saved and the page shows it in place (no revalidation, rule of
// PR 103); the database's guards decide (a record something current uses is
// not deactivated: mdf.record_in_use).

const m = messages.mdf;
const d = m.detail;

interface Props {
  object: MdfObjectCode;
  initialRecord: MdfRecordView;
  /** May write: the object's key from the registry (edit) and an AAL2 session. */
  canEdit: boolean;
  /** true: something current uses the record; null: unknown (the read failed), the database decides. */
  inUse: boolean | null;
  options: MdfFormOptions;
  /** Today in the tenant's time zone (YYYY-MM-DD, D42): the end date offered by default. */
  today: string;
}

type Open = "edit" | "end" | "deactivate" | null;

export default function MdfRecord({ object, initialRecord, canEdit, inUse, options, today }: Props) {
  const [record, setRecord] = useState(initialRecord);
  const [stale, setStale] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [open, setOpen] = useState<Open>(null);
  const [activating, setActivating] = useState(false);
  const focusAfter = useRef<string | null>(null);
  const toast = useToast();
  const name = record.labels["es-MX"];

  useEffect(() => {
    if (open || activating || !focusAfter.current) return;
    const target = focusAfter.current;
    focusAfter.current = null;
    // A stale view hides the actions: the focus goes to the notice that says so, never to the page's body.
    (document.getElementById(target) ?? document.getElementById("mdf-stale") ?? document.getElementById("mdf-record-heading"))?.focus();
  }, [open, activating, record, stale]);

  /** Shows the record as saved, or marks the view stale when it could not be read again. */
  function applySaved(result: MdfSaved, message: string) {
    setError(null);
    if (result.data.record) {
      setRecord(result.data.record);
      setStale(false);
    } else setStale(true);
    toast.success(result.data.changed ? message : m.unchanged);
  }

  async function activate() {
    if (activating) return;
    setActivating(true);
    setError(null);
    // The same button, now «Desactivar».
    focusAfter.current = "mdf-status";
    try {
      const result = await setMdfRecordStatusAction({ object, recordId: record.id, updatedAt: record.updatedAt, status: "active" });
      if (!result.success) {
        // A refusal: the focus goes to the message that says why.
        focusAfter.current = "mdf-error";
        setError(result.error);
      } else applySaved(result, m.activated(name));
    } catch {
      // No answer: the change may or may not have been saved.
      setStale(true);
      setError(m.errors.unconfirmed);
    } finally {
      setActivating(false);
    }
  }

  /** A field as read: a reference or a workflow by its name and code, a picklist value by its label. */
  const fieldValue = (field: MdfField): string => {
    const value = record.fields[field.code] ?? null;
    if (value === null) return d.none;
    if (field.type === "object") {
      const option = options.references[field.code]?.find((o) => o.code === value);
      return option ? `${option.name} (${value})` : value;
    }
    if (field.type === "picklist" && field.picklist) return options.picklists[field.picklist]?.find((v) => v.code === value)?.label ?? value;
    if (field.type === "workflow") {
      const workflow = options.workflows.find((w) => w.code === value);
      return workflow ? `${workflow.name} (${value})` : value;
    }
    return value;
  };

  return (
    <div className="space-y-section">
      {stale && (
        <p id="mdf-stale" tabIndex={-1} role="alert" className="rounded-lg border border-warning-line bg-warning-subtle px-4 py-2 text-sm text-warning-fg">
          {m.errors.viewStale}
        </p>
      )}
      {error && (
        <p id="mdf-error" tabIndex={-1} role="alert" className="rounded-lg border border-danger-line bg-danger-subtle px-4 py-2 text-sm text-danger-fg">
          {error}
        </p>
      )}

      <section aria-labelledby="mdf-record-heading" data-glass-card className="space-y-4 rounded-xl border border-line bg-surface p-4 md:p-card">
        <h2 id="mdf-record-heading" tabIndex={-1} className="text-lg font-semibold text-fg">
          {d.heading}
        </h2>
        <dl className="grid gap-4 text-sm sm:grid-cols-2 lg:grid-cols-3">
          <div>
            <dt className="text-fg-subtle">{d.code}</dt>
            <dd className="mt-1 font-mono text-fg">{record.code}</dd>
          </div>
          <div>
            <dt className="text-fg-subtle">{d.status}</dt>
            <dd className="mt-1">
              <MdfStatusBadges record={record} inUse={inUse === true} />
            </dd>
          </div>
          <div>
            <dt className="text-fg-subtle">{d.validity}</dt>
            <dd className="mt-1 text-fg">{m.validity(record.effectiveStart, record.effectiveEnd ?? m.openEnded)}</dd>
          </div>
          <div>
            <dt className="text-fg-subtle">{m.form.labelEs}</dt>
            <dd className="mt-1 text-fg">{record.labels["es-MX"]}</dd>
          </div>
          <div>
            <dt className="text-fg-subtle">{m.form.labelEn}</dt>
            <dd className="mt-1 text-fg">{record.labels["en-US"] !== undefined ? <span lang="en-US">{record.labels["en-US"]}</span> : d.none}</dd>
          </div>
          {/* D66 (PR 5e): in the published order, with the tenant's labels, without the hidden fields. */}
          {shownFields(object, options.config).map((field) => (
            <div key={field.code}>
              <dt className="text-fg-subtle">{fieldLabel(object, options.config, field.code)}</dt>
              <dd className="mt-1 text-fg">{fieldValue(field)}</dd>
            </div>
          ))}
        </dl>
        {canEdit && !stale && (
          <div className="flex flex-wrap gap-3">
            <Button id="mdf-edit" variant="secondary" disabled={activating} onClick={() => setOpen("edit")}>
              {d.edit}
            </Button>
            <Button id="mdf-end" variant="secondary" disabled={activating} onClick={() => setOpen("end")}>
              {d.endValidity}
            </Button>
            {record.status === "active" ? (
              <Button id="mdf-status" variant="ghost" onClick={() => setOpen("deactivate")}>
                {d.deactivate}
              </Button>
            ) : (
              <Button id="mdf-status" variant="ghost" loading={activating} onClick={() => void activate()}>
                {d.activate}
              </Button>
            )}
          </div>
        )}
      </section>

      {canEdit && (
        <>
          <RecordDialog
            open={open === "edit"}
            object={object}
            record={record}
            options={options}
            today={today}
            onClose={() => {
              // The native close event calls this again once the Dialog closed: only the first call counts.
              if (open !== "edit") return;
              focusAfter.current = "mdf-edit";
              setOpen(null);
            }}
            onSaved={(result, label) => {
              focusAfter.current = "mdf-edit";
              setOpen(null);
              applySaved(result, m.updated(label));
            }}
            onLost={() => setStale(true)}
          />
          <EndValidityDialog
            open={open === "end"}
            object={object}
            record={record}
            today={today}
            onClose={() => {
              if (open !== "end") return;
              focusAfter.current = "mdf-end";
              setOpen(null);
            }}
            onSaved={(result, date) => {
              focusAfter.current = "mdf-end";
              setOpen(null);
              applySaved(result, m.validityEnded(name, date));
            }}
            onLost={() => setStale(true)}
          />
          <DeactivateDialog
            open={open === "deactivate"}
            object={object}
            record={record}
            inUse={inUse}
            onClose={() => {
              if (open !== "deactivate") return;
              focusAfter.current = "mdf-status";
              setOpen(null);
            }}
            onSaved={(result) => {
              // The same button, now «Activar».
              focusAfter.current = "mdf-status";
              setOpen(null);
              applySaved(result, m.deactivated(name));
            }}
            onLost={() => setStale(true)}
          />
        </>
      )}
    </div>
  );
}

function EndValidityDialog({
  open,
  object,
  record,
  today,
  onClose,
  onSaved,
  onLost,
}: {
  open: boolean;
  object: MdfObjectCode;
  record: MdfRecordView;
  today: string;
  onClose: () => void;
  onSaved: (result: MdfSaved, date: string) => void;
  onLost: () => void;
}) {
  const e = m.endDialog;
  const { failure, saving, run, formRef } = useDialogAction(open, onLost);

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const date = String(new FormData(event.currentTarget).get("effectiveEnd") ?? "");
    void run(
      () => endMdfRecordValidityAction({ object, recordId: record.id, updatedAt: record.updatedAt, effectiveEnd: date }),
      (result) => onSaved(result, date),
    );
  }

  return (
    <Dialog open={open} onClose={onClose} title={e.title(record.labels["es-MX"])} busy={saving}>
      {open && (
        <form ref={formRef} onSubmit={submit} className="space-y-5" noValidate>
          <p className="text-sm text-fg-muted">{e.body}</p>
          <InputField
            name="effectiveEnd"
            label={e.date}
            type="date"
            required
            defaultValue={record.effectiveEnd ?? (today < record.effectiveStart ? record.effectiveStart : today)}
            error={failure?.field === "effectiveEnd" ? failure.error : undefined}
          />
          <FormError failure={failure} />
          <div className="flex flex-wrap gap-3 pt-1">
            <Button type="submit" className="flex-1" loading={saving}>
              {e.submit}
            </Button>
            <Button variant="secondary" onClick={onClose} disabled={saving}>
              {m.form.cancel}
            </Button>
          </div>
        </form>
      )}
    </Dialog>
  );
}

function DeactivateDialog({
  open,
  object,
  record,
  inUse,
  onClose,
  onSaved,
  onLost,
}: {
  open: boolean;
  object: MdfObjectCode;
  record: MdfRecordView;
  inUse: boolean | null;
  onClose: () => void;
  onSaved: (result: MdfSaved) => void;
  onLost: () => void;
}) {
  const dd = m.deactivateDialog;
  const { failure, saving, run, formRef } = useDialogAction(open, onLost);

  return (
    <Dialog open={open} onClose={onClose} title={dd.title(record.labels["es-MX"])} busy={saving}>
      <div ref={formRef} className="space-y-5">
        <p className="text-sm text-fg-muted">{dd.body}</p>
        {inUse !== false && (
          <p id="mdf-in-use" className="text-sm text-fg">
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
            aria-describedby={inUse ? "mdf-in-use" : undefined}
            onClick={() => void run(() => setMdfRecordStatusAction({ object, recordId: record.id, updatedAt: record.updatedAt, status: "inactive" }), onSaved)}
          >
            {dd.submit}
          </Button>
          <Button variant="secondary" onClick={onClose} disabled={saving}>
            {m.form.cancel}
          </Button>
        </div>
      </div>
    </Dialog>
  );
}
