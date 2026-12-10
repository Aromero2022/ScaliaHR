"use client";

import { useEffect, useRef, useState, type FormEvent } from "react";
import { messages } from "@/lib/i18n/es-MX";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { InputField, SelectField } from "@/components/ui/field";
import { configLabel, orderedFields, settingOf, type FieldSetting, type ObjectConfig } from "@/lib/mdf/config";
import { mdfFieldLabel, mdfObjectName } from "@/lib/mdf/labels";
import { mdfFields, type MdfField, type MdfObjectCode } from "@/lib/mdf/registry";
import { choicesOn, type FormPicklists } from "@/lib/picklists/form";
import {
  createMdfRecordAction,
  updateMdfRecordAction,
  type MdfActionResult,
} from "@/app/(protected)/admin-center/manage-data/actions";
import type { MdfOption, MdfRecordView, MdfReferenceOptions, MdfWorkflowOption } from "@/lib/mdf/admin-view";

// D66 (Phase 11, PR 5b): the form of one record of «Gestionar datos», built
// from the registry (one control per field, in its order), in the Dialog of
// D43. Each control's name is the path the server's zod refusal names
// («code», «labels.es-MX», «effectiveEnd», «fields.<field_code>»), so a
// refusal lands under its own field and the focus goes there (WCAG 3.3.1).
// A reference is chosen by the referenced record's code (D58); a select
// offers the records that are active and valid today, plus the one the
// record already has. Values are plain text: React renders them as text.
// D66 (PR 5e): the fields follow the tenant's published configuration: its
// order, its labels, its required; a hidden field is not in the form and is
// sent as the record has it (the CSV still carries every column).
// D66 (PR 5f): a workflow field offers the tenant's published workflows, by
// name and code; the database refuses a code with no published version.

const m = messages.mdf;
const f = m.form;

export type MdfSaved = Extract<MdfActionResult, { success: true }>;

type Failure = { error: string; field?: string };

/** What the forms offer: the referenced objects' records, the picklists' values, the published configuration and workflows (loadMdfForm). */
export interface MdfFormOptions {
  references: MdfReferenceOptions;
  picklists: FormPicklists;
  config: ObjectConfig;
  workflows: readonly MdfWorkflowOption[];
}

/** The object's fields as its published configuration shows them: in its order, without the hidden ones. */
export function shownFields(object: MdfObjectCode, config: ObjectConfig): MdfField[] {
  const byCode = new Map<string, MdfField>(mdfFields(object).map((field) => [field.code, field]));
  return orderedFields(config).flatMap((f) => {
    const field = byCode.get(f.code);
    return field && settingOf(config, f).visible ? [field] : [];
  });
}

/** A field's label: the tenant's, else the platform's. */
export const fieldLabel = (object: MdfObjectCode, config: ObjectConfig, code: string) => configLabel(config, code, mdfFieldLabel(object, code));

/** A refusal that belongs to no field; one that does is shown under its field instead. */
export function FormError({ failure }: { failure: Failure | null }) {
  if (!failure || failure.field) return null;
  return (
    <p data-form-error tabIndex={-1} role="alert" className="rounded-lg border border-danger-line bg-danger-subtle px-4 py-2 text-sm text-danger-fg">
      {failure.error}
    </p>
  );
}

/** How long a held dialog waits for the next page before it can be closed again. */
const HOLD_MS = 10_000;

const fieldError = (failure: Failure | null, name: string) => (failure?.field === name ? failure.error : undefined);

/**
 * Runs an action from a Dialog. A refusal stays in the Dialog, under its field
 * when it has one, and the focus goes to that field (or to the message). A
 * call that does not answer may have saved: the view is marked stale (`onLost`).
 */
export function useDialogAction(open: boolean, onLost: () => void) {
  const [failure, setFailure] = useState<Failure | null>(null);
  const [saving, setSaving] = useState(false);
  const formRef = useRef<HTMLFormElement & HTMLDivElement>(null);
  // A new opening starts clean, from its first render: an earlier refusal is never shown (or read) again.
  const [wasOpen, setWasOpen] = useState(open);
  if (open !== wasOpen) {
    setWasOpen(open);
    if (open) setFailure(null);
  }
  useEffect(() => {
    if (!failure || saving) return;
    const form = formRef.current;
    const field = failure.field ? form?.querySelector<HTMLElement>(`[name="${CSS.escape(failure.field)}"]`) : null;
    // A refusal on a field this form has no control for is shown as the form's own message.
    if (failure.field && form && !field) {
      setFailure({ error: failure.error });
      return;
    }
    (field ?? form?.querySelector<HTMLElement>("[data-form-error]"))?.focus();
  }, [failure, saving]);
  async function run(call: () => Promise<MdfActionResult>, onSaved: (result: MdfSaved) => void) {
    if (saving) return;
    setSaving(true);
    setFailure(null);
    try {
      const result = await call();
      if (!result.success) setFailure(result.field ? { error: result.error, field: result.field } : { error: result.error });
      else onSaved(result);
    } catch {
      // No answer: the change may or may not have been saved, so the view is marked stale and the message says so.
      onLost();
      setFailure({ error: m.errors.unconfirmed });
    } finally {
      setSaving(false);
    }
  }
  return { failure, saving, run, formRef };
}

/** A reference's options: the current records and the one already chosen (marked when it is not current); never the record itself. */
function referenceChoices(options: readonly MdfOption[], saved: string | null, self: string | null): MdfOption[] {
  return options.filter((o) => o.code !== self && (o.current || o.code === saved));
}

function FieldControl({
  field,
  object,
  record,
  options,
  date,
  failure,
  setting,
}: {
  field: MdfField;
  object: MdfObjectCode;
  record: MdfRecordView | null;
  options: MdfFormOptions;
  /** The field's published setting: its label and whether it is required (the platform's, or more). */
  setting: FieldSetting;
  /** The record's start date: a picklist offers the values valid then. */
  date: string;
  failure: Failure | null;
}) {
  const name = `fields.${field.code}`;
  const label = fieldLabel(object, options.config, field.code);
  const required = setting.required;
  const saved = record?.fields[field.code] ?? null;
  const error = fieldError(failure, name);
  const [chosen, setChosen] = useState(saved ?? "");

  if (field.type === "object") {
    const choices = referenceChoices(options.references[field.code] ?? [], saved, field.refObject === object ? (record?.code ?? null) : null);
    return (
      <SelectField name={name} label={label} required={required} defaultValue={saved ?? ""} error={error}>
        <option value="">{required ? f.chooseRequired : f.choose}</option>
        {choices.map((o) => (
          <option key={o.code} value={o.code}>
            {`${o.name} (${o.code})${o.current ? "" : m.notCurrentSuffix}`}
          </option>
        ))}
      </SelectField>
    );
  }
  if (field.type === "picklist") {
    const values = field.picklist ? options.picklists[field.picklist] : undefined;
    const current = saved ? { code: saved, label: values?.find((v) => v.code === saved)?.label ?? saved } : null;
    return (
      <SelectField name={name} label={label} required={required} value={chosen} onChange={(e) => setChosen(e.target.value)} error={error}>
        <option value="">{required ? f.chooseRequired : f.choose}</option>
        {choicesOn(values, date, current, chosen).map((c) => (
          <option key={c.code} value={c.code}>
            {c.label}
          </option>
        ))}
      </SelectField>
    );
  }
  if (field.type === "workflow") {
    // The saved code always has a published version (the foreign key); it is listed even if this read missed it.
    const choices = saved && !options.workflows.some((w) => w.code === saved) ? [...options.workflows, { code: saved, name: saved }] : options.workflows;
    return (
      <SelectField name={name} label={label} hint={m.fieldHints.workflow} required={required} defaultValue={saved ?? ""} error={error}>
        <option value="">{required ? f.chooseRequired : f.choose}</option>
        {choices.map((w) => (
          <option key={w.code} value={w.code}>
            {`${w.name} (${w.code})`}
          </option>
        ))}
      </SelectField>
    );
  }
  const hint = field.textFormat === "iana_timezone" ? m.fieldHints.timezone : field.code === "rfc" ? m.fieldHints.rfc : undefined;
  return (
    <InputField
      name={name}
      label={label}
      hint={hint}
      required={required}
      maxLength={field.maxLength ?? undefined}
      autoComplete="off"
      spellCheck={false}
      defaultValue={saved ?? ""}
      error={error}
    />
  );
}

/**
 * Creates a record (`record` null) or edits one. The code is typed once, on
 * creation, and shown afterwards: it never changes (D66).
 */
export function RecordDialog({
  open,
  object,
  record,
  options,
  today,
  onClose,
  onSaved,
  onLost,
  holdAfterSave = false,
}: {
  open: boolean;
  object: MdfObjectCode;
  record: MdfRecordView | null;
  options: MdfFormOptions;
  /** Today in the tenant's time zone (YYYY-MM-DD, D42): a new record's default start. */
  today: string;
  onClose: () => void;
  onSaved: (result: MdfSaved, name: string) => void;
  onLost: () => void;
  /** Stays busy after a save, until the page that follows replaces this one (a new record opens its page). */
  holdAfterSave?: boolean;
}) {
  const { failure, saving, run, formRef } = useDialogAction(open, onLost);
  const [start, setStart] = useState(record?.effectiveStart ?? today);
  const [held, setHeld] = useState(false);
  useEffect(() => {
    if (!open) return;
    setStart(record?.effectiveStart ?? today);
    setHeld(false);
  }, [open, record, today]);
  // A save that is not followed by the next page within a while gives the dialog back (Cancel, Escape).
  useEffect(() => {
    if (!held) return;
    const release = window.setTimeout(() => setHeld(false), HOLD_MS);
    return () => window.clearTimeout(release);
  }, [held]);
  const busy = saving || held;
  const fields = mdfFields(object);
  const shown = shownFields(object, options.config);
  const name = mdfObjectName(object).one;

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (held) return;
    const data = new FormData(event.currentTarget);
    const text = (key: string) => String(data.get(key) ?? "");
    const labelEs = text("labels.es-MX");
    const common = {
      object,
      labels: { "es-MX": labelEs, "en-US": text("labels.en-US") },
      effectiveStart: text("effectiveStart"),
      effectiveEnd: text("effectiveEnd") || null,
      // A hidden field is sent as the record has it: hiding it never clears it.
      fields: Object.fromEntries(
        fields.map((field) => [field.code, shown.includes(field) ? text(`fields.${field.code}`) || null : (record?.fields[field.code] ?? null)]),
      ),
    };
    void run(
      () =>
        record
          ? updateMdfRecordAction({ ...common, recordId: record.id, updatedAt: record.updatedAt })
          : createMdfRecordAction({ ...common, code: text("code") }),
      (result) => {
        if (holdAfterSave) setHeld(true);
        onSaved(result, labelEs.trim());
      },
    );
  }

  return (
    <Dialog open={open} onClose={onClose} title={record ? f.editTitle(record.labels["es-MX"]) : f.newTitle(name)} busy={busy}>
      {/* Mounted per opening (key), so every control starts from the record as it is now. */}
      {open && (
        <form key={record?.updatedAt ?? "new"} ref={formRef} onSubmit={submit} className="space-y-5" noValidate>
          {record ? (
            <p className="text-sm text-fg-muted">
              {`${f.code}: `}
              <code className="font-mono text-fg">{record.code}</code>
            </p>
          ) : (
            <InputField name="code" label={f.code} hint={f.codeHint} required autoComplete="off" spellCheck={false} maxLength={64} error={fieldError(failure, "code")} />
          )}
          <InputField name="labels.es-MX" label={f.labelEs} required maxLength={200} defaultValue={record?.labels["es-MX"] ?? ""} error={fieldError(failure, "labels.es-MX")} />
          <InputField
            name="labels.en-US"
            label={f.labelEn}
            lang="en-US"
            maxLength={200}
            defaultValue={record?.labels["en-US"] ?? ""}
            error={fieldError(failure, "labels.en-US")}
          />
          <InputField
            name="effectiveStart"
            label={f.start}
            type="date"
            required
            value={start}
            onChange={(e) => setStart(e.target.value)}
            error={fieldError(failure, "effectiveStart")}
          />
          <InputField name="effectiveEnd" label={f.end} hint={f.endHint} type="date" defaultValue={record?.effectiveEnd ?? ""} error={fieldError(failure, "effectiveEnd")} />
          {shown.map((field) => (
            <FieldControl
              key={field.code}
              field={field}
              object={object}
              record={record}
              options={options}
              date={start || today}
              failure={failure}
              setting={settingOf(options.config, field)}
            />
          ))}
          <FormError failure={failure} />
          <div className="flex flex-wrap gap-3 pt-1">
            <Button type="submit" className="flex-1" loading={busy}>
              {record ? f.save : f.createSubmit}
            </Button>
            <Button variant="secondary" onClick={onClose} disabled={busy}>
              {f.cancel}
            </Button>
          </div>
        </form>
      )}
    </Dialog>
  );
}
