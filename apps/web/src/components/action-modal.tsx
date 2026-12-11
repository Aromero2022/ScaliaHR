"use client";

import { fullReload } from "@/lib/navigation/full-reload";
import { useEffect, useId, useRef, useState, useTransition, type Ref } from "react";
import { Dialog } from "@/components/ui/dialog";
import { PersonalInfoSteps, type PersonalInfoValues } from "@/components/personal-info-steps";
import { changedField } from "@/lib/ec/changed-field";
import { ecFieldView, type EcFormConfigs } from "@/lib/ec/form-config";
import {
  createJobChange,
  createCompensationChange,
  type CurrentJob,
  type CurrentPay,
  type EcCurrentCodes,
} from "@/app/(protected)/employees/[id]/actions";
import { messages } from "@/lib/i18n/es-MX";
import { picklistOf } from "@/lib/picklists/bindings";
import { reasonsKey } from "@/lib/event-reasons/forms";
import { choicesOn, type CurrentCode, type FormPicklists } from "@/lib/picklists/form";

type SelectOption = { id: string; label: string };

type ActionModalProps = {
  employeeId: string;
  /** D42: today's date (YYYY-MM-DD) in the tenant's time zone, from the server. */
  today: string;
  employeeName: string;
  positions: SelectOption[];
  departments: SelectOption[];
  jobClassifications: SelectOption[];
  managers: SelectOption[];
  locations: SelectOption[];
  /** PR 127: the open records, so each form starts from them; the server carries the fields in force anyway. */
  currentJob: CurrentJob | null;
  currentPay: CurrentPay | null;
  currentPersonal: PersonalInfoValues | null;
  /** D45: the lists could not be loaded; the dialog shows this and no form can be sent. */
  loadError?: string | null;
  /** D65 (PR 4b): the EC picklists' active values with their validity (reason, currency, pay group…). */
  picklists: FormPicklists;
  /** The current records' picklist codes and labels. */
  currentCodes: EcCurrentCodes;
  /**
   * D66 (PR 5e): the published configuration of each form's element: a field's label, whether it shows
   * (a hidden one is not sent, so the record keeps its value) and whether it is required. The layout stays.
   */
  configs: EcFormConfigs;
};

export type ActionKind = "job" | "compensation" | "personal";

/** 9c PR 6a: the menu's options and the dialog's titles. */
export const ACTION_TITLES: Record<ActionKind, string> = {
  job: "Cambio de puesto",
  compensation: "Cambio de compensación",
  personal: "Actualizar información personal",
};

/**
 * 9c PR 6a: one "Tomar Acción" button. The menu picks the action and this
 * dialog (the Dialog of D43) opens on that form; it has no button of its own
 * and no second choice of type. `action` null keeps it closed.
 */
export default function ActionModal({
  action,
  onClose,
  employeeName,
  ...form
}: ActionModalProps & { action: ActionKind | null; onClose: () => void }) {
  const title = action ? (employeeName ? `${ACTION_TITLES[action]} — ${employeeName}` : ACTION_TITLES[action]) : "";
  return (
    <Dialog open={action !== null} onClose={onClose} title={title}>
      {action && <ActionForm action={action} {...form} />}
    </Dialog>
  );
}

/** Rendered only while the dialog is open, so each opening starts without feedback. */
function ActionForm({
  action,
  employeeId,
  today,
  positions,
  departments,
  jobClassifications,
  managers,
  locations,
  currentJob,
  currentPay,
  currentPersonal,
  loadError = null,
  picklists,
  currentCodes,
  configs,
}: Omit<ActionModalProps, "employeeName"> & { action: ActionKind }) {
  const [isPending, startTransition] = useTransition();
  // D65 (PR 4b): the effective date the lists offer their values on.
  const [date, setDate] = useState(today);
  const onDate = (value: string) => {
    if (/^\d{4}-\d{2}-\d{2}$/.test(value)) setDate(value);
  };
  // What the person picked in each list, kept listed if a new date leaves it out (choicesOn).
  const [chosen, setChosen] = useState<Record<string, string>>({});
  const [feedback, setFeedback] = useState<{ ok: boolean; msg: string; field?: "eventReason" } | null>(null);
  // D66 (PR 5c): a refused reason is the field's error; the field takes the focus, the alert says to check it.
  const reasonRef = useRef<HTMLSelectElement>(null);
  useEffect(() => {
    if (feedback?.field === "eventReason") reasonRef.current?.focus();
  }, [feedback]);
  const list = (name: string, label: string, picklist: string, selected?: CurrentCode, extra: { required?: boolean; defaultCode?: string } = {}) => {
    const reason = name === "eventReason";
    const choices = choicesOn(picklists[picklist], date, selected, chosen[name]);
    return (
      <PicklistSelect
        name={name}
        label={label}
        choices={choices}
        required={extra.required}
        defaultValue={selected?.code ?? extra.defaultCode}
        onChange={(code) => {
          setChosen((prev) => ({ ...prev, [name]: code }));
          // A refused reason's error goes once another is picked, as in the personal data form.
          if (reason) setFeedback((prev) => (prev?.field === "eventReason" ? null : prev));
        }}
        // An empty reason list cannot be sent: the field says why (D66, PR 5c).
        hint={reason && choices.length === 0 ? messages.eventReasons.noneOffered : undefined}
        error={reason && feedback?.field === "eventReason" ? feedback.msg : undefined}
        selectRef={reason ? reasonRef : undefined}
      />
    );
  };

  const job = (code: string) => ecFieldView(configs.job, code);
  const pay = (code: string) => ecFieldView(configs.compensation, code);
  // A list the configuration hides is not in the form: it sends nothing and the record keeps its value.
  const kept = (shown: boolean, form: FormData, name: string, initial: string | number | null | undefined) =>
    shown ? changedField(form, name, initial) : undefined;

  async function handleJobSubmit(form: FormData) {
    if (loadError) return;
    setFeedback(null);
    startTransition(async () => {
      const result = await createJobChange({
        userId: employeeId,
        startDate: form.get("startDate") as string,
        jobTitle: form.get("jobTitle") as string,
        // PR 127: a list left as it started sends nothing, and the server keeps the value in force.
        positionId: changedField(form, "positionId", currentJob?.positionId),
        departmentId: kept(job("department").visible, form, "departmentId", currentJob?.departmentId),
        jobClassificationId: kept(job("job_classification").visible, form, "jobClassificationId", currentJob?.jobClassificationId),
        managerId: changedField(form, "managerId", currentJob?.managerId),
        locationId: kept(job("location").visible, form, "locationId", currentJob?.locationId),
        eventReason: form.get("eventReason") as string,
      });
      if (result.success) {
        // D66 (PR 5h): a reason with a workflow sends the change for approval instead of writing it.
        const msg = result.data.pending ? messages.ecPending.jobSent : "Cambio de puesto registrado";
        setFeedback({ ok: true, msg });
        // D59 (PR 7): the action renders the profile again no more; a full load shows the change, and the
        // message is said once it has loaded (fullReload), not torn down by the reload.
        fullReload(msg);
      } else {
        setFeedback({ ok: false, msg: result.error, field: result.field });
      }
    });
  }

  async function handleCompSubmit(form: FormData) {
    if (loadError) return;
    setFeedback(null);
    startTransition(async () => {
      const result = await createCompensationChange({
        userId: employeeId,
        startDate: form.get("startDate") as string,
        baseSalary: Number(form.get("baseSalary")),
        currency: form.get("currency") as string,
        // Left as it started (also on an empty dialog, when RLS hides the record) it keeps the frequency in force.
        payFrequency: (changedField(form, "payFrequency", currentPay?.frequency ?? "monthly") ?? undefined) as
          | "monthly"
          | "biweekly"
          | "weekly"
          | "annual"
          | undefined,
        bonusTargetPct: changedNumber(kept(pay("bonus_target").visible, form, "bonusTargetPct", currentPay?.bonusTargetPct)),
        payGroup: kept(pay("pay_group").visible, form, "payGroup", currentCodes.payGroup?.code),
        eventReason: form.get("eventReason") as string,
      });
      if (result.success) {
        const msg = result.data.pending ? messages.ecPending.compensationSent : "Cambio de compensación registrado";
        setFeedback({ ok: true, msg });
        // D59 (PR 7): the action renders the profile again no more; a full load shows the change, and the
        // message is said once it has loaded (fullReload), not torn down by the reload.
        fullReload(msg);
      } else {
        setFeedback({ ok: false, msg: result.error, field: result.field });
      }
    });
  }

  return (
    <>
      {loadError && (
        <div role="alert" className="mb-4 rounded-lg border border-danger-line bg-danger-subtle px-4 py-2 text-sm text-danger-fg">
          {loadError}
        </div>
      )}

      {/* Live regions stay in the page and only their text changes, so screen readers announce it (4.1.3). The personal
          information form has its own (PersonalInfoSteps). */}
      {action !== "personal" && (
        <>
          <div role="alert" className={feedback && !feedback.ok ? "mb-4 rounded-lg border border-danger-line bg-danger-subtle px-4 py-2 text-sm text-danger-fg" : undefined}>
            {feedback && !feedback.ok ? (feedback.field ? messages.personalInfoForm.fixFields : feedback.msg) : null}
          </div>
          <div role="status" className={feedback?.ok ? "mb-4 rounded-lg border border-success-line bg-success-subtle px-4 py-2 text-sm text-success-fg" : undefined}>
            {feedback?.ok ? feedback.msg : null}
          </div>
        </>
      )}

      {action === "job" && (
        <form action={handleJobSubmit} className="space-y-4">
          <InputField name="startDate" label="Fecha Efectiva" type="date" defaultValue={today} required onChange={onDate} />
          {/* PR 127: the form starts from the open record; an empty list chosen clears its field. */}
          <InputField name="jobTitle" label={job("job_title").label} required defaultValue={currentJob?.jobTitle} />
          {/* Position and manager are platform columns, outside the configuration (D66, PR 5e). */}
          <SelectField name="positionId" label="Posición" options={positions} defaultValue={currentJob?.positionId ?? undefined} />
          {job("department").visible && (
            <SelectField
              name="departmentId"
              label={job("department").label}
              required={job("department").required}
              options={departments}
              defaultValue={currentJob?.departmentId ?? undefined}
            />
          )}
          {job("job_classification").visible && (
            <SelectField
              name="jobClassificationId"
              label={job("job_classification").label}
              required={job("job_classification").required}
              options={jobClassifications}
              defaultValue={currentJob?.jobClassificationId ?? undefined}
            />
          )}
          <SelectField name="managerId" label="Manager" options={managers} defaultValue={currentJob?.managerId ?? undefined} />
          {job("location").visible && (
            <SelectField
              name="locationId"
              label={job("location").label}
              required={job("location").required}
              options={locations}
              defaultValue={currentJob?.locationId ?? undefined}
            />
          )}
          {list("eventReason", job("event_reason").label, reasonsKey("job"), undefined, { required: true })}
          <SubmitButton pending={isPending} blocked={!!loadError || !!feedback?.ok} label="Registrar Cambio" />
        </form>
      )}

      {action === "compensation" && (
        <form action={handleCompSubmit} className="space-y-4">
          <InputField name="startDate" label="Fecha Efectiva" type="date" defaultValue={today} required onChange={onDate} />
          <InputField name="baseSalary" label={pay("base_salary").label} type="number" required defaultValue={currentPay ? String(currentPay.baseSalary) : undefined} />
          <div className="grid grid-cols-2 gap-3">
            {list("currency", pay("currency").label, picklistOf("ec_compensation", "currency"), currentCodes.currency, { required: true, defaultCode: "MXN" })}
            <SelectField
              name="payFrequency"
              label="Frecuencia"
              options={[
                { id: "monthly", label: "Mensual" },
                { id: "biweekly", label: "Quincenal" },
                { id: "weekly", label: "Semanal" },
                { id: "annual", label: "Anual" },
              ]}
              defaultValue={currentPay?.frequency ?? "monthly"}
            />
          </div>
          {pay("bonus_target").visible && (
            <InputField
              name="bonusTargetPct"
              label={pay("bonus_target").label}
              type="number"
              required={pay("bonus_target").required}
              defaultValue={currentPay?.bonusTargetPct != null ? String(currentPay.bonusTargetPct) : undefined}
            />
          )}
          {pay("pay_group").visible &&
            list("payGroup", pay("pay_group").label, picklistOf("ec_compensation", "pay_group"), currentCodes.payGroup, { required: pay("pay_group").required })}
          {list("eventReason", pay("event_reason").label, reasonsKey("compensation"), undefined, { required: true })}
          <SubmitButton pending={isPending} blocked={!!loadError || !!feedback?.ok} label="Registrar Cambio" />
        </form>
      )}

      {action === "personal" && (
        // 9c PR 6d: a long form, in steps (D51).
        <PersonalInfoSteps
          employeeId={employeeId}
          today={today}
          current={currentPersonal}
          blocked={!!loadError}
          picklists={picklists}
          currentCodes={currentCodes}
          config={configs.personal}
        />
      )}
    </>
  );
}

function InputField({
  name,
  label,
  type = "text",
  required,
  defaultValue,
  onChange,
}: {
  name: string;
  label: string;
  type?: string;
  required?: boolean;
  defaultValue?: string;
  onChange?: (value: string) => void;
}) {
  return (
    <label className="block">
      <span className="mb-1 block text-xs font-medium uppercase tracking-wider text-fg-subtle">
        {label}
        {required && <span className="text-danger-fg"> *</span>}
      </span>
      <input
        name={name}
        type={type}
        required={required}
        defaultValue={defaultValue}
        onChange={onChange ? (e) => onChange(e.target.value) : undefined}
        step={type === "number" ? "0.01" : undefined}
        className="w-full rounded-lg border border-control bg-surface-raised px-3 py-2 text-sm text-fg placeholder:text-fg-subtle focus:border-focus focus:outline-none focus:ring-1 focus:ring-focus"
      />
    </label>
  );
}

function SelectField({
  name,
  label,
  options,
  required,
  defaultValue,
}: {
  name: string;
  label: string;
  options: { id: string; label: string }[];
  required?: boolean;
  defaultValue?: string;
}) {
  return (
    <label className="block">
      <span className="mb-1 block text-xs font-medium uppercase tracking-wider text-fg-subtle">
        {label}
        {required && <span className="text-danger-fg"> *</span>}
      </span>
      <select
        name={name}
        required={required}
        defaultValue={defaultValue ?? ""}
        className="w-full rounded-lg border border-control bg-surface-raised px-3 py-2 text-sm text-fg focus:border-focus focus:outline-none focus:ring-1 focus:ring-focus"
      >
        <option value="">— Seleccionar —</option>
        {options.map((o) => (
          <option key={o.id} value={o.id}>
            {o.label}
          </option>
        ))}
      </select>
    </label>
  );
}

/**
 * D65 (PR 4b): a list of the Picklist Center. The choices are the values valid
 * on the form's date, with the record's current code first when it is no
 * longer offered (choicesOn). Labels are React text only.
 */
function PicklistSelect({
  name,
  label,
  choices,
  required,
  defaultValue,
  onChange,
  hint,
  error,
  selectRef,
}: {
  name: string;
  label: string;
  choices: { code: string; label: string }[];
  required?: boolean;
  defaultValue?: string;
  onChange: (code: string) => void;
  hint?: string;
  error?: string;
  selectRef?: Ref<HTMLSelectElement>;
}) {
  const id = useId();
  const describedBy = [hint ? `${id}-hint` : null, error ? `${id}-error` : null].filter(Boolean).join(" ") || undefined;
  // The hint and the error are the select's description, not its name: they sit outside the <label>.
  return (
    <div>
      <label htmlFor={id} className="mb-1 block text-xs font-medium uppercase tracking-wider text-fg-subtle">
        {label}
        {/* The select's «required» already says it to a screen reader. */}
        {required && (
          <span aria-hidden="true" className="text-danger-fg">
            {" "}
            *
          </span>
        )}
      </label>
      <select
        id={id}
        ref={selectRef}
        name={name}
        required={required}
        defaultValue={defaultValue ?? ""}
        onChange={(e) => onChange(e.target.value)}
        aria-describedby={describedBy}
        aria-invalid={error ? true : undefined}
        className="w-full rounded-lg border border-control bg-surface-raised px-3 py-2 text-sm text-fg focus:border-focus focus:outline-none focus:ring-1 focus:ring-focus aria-invalid:border-danger"
      >
        <option value="">{messages.picklistFields.choose}</option>
        {choices.map((c) => (
          <option key={c.code} value={c.code}>
            {c.label}
          </option>
        ))}
      </select>
      {hint && (
        <span id={`${id}-hint`} className="mt-1 block text-xs text-fg-subtle">
          {hint}
        </span>
      )}
      {error && (
        <span id={`${id}-error`} className="mt-1 block text-xs text-danger-fg">
          {error}
        </span>
      )}
    </div>
  );
}

function SubmitButton({ pending, blocked, label }: { pending: boolean; blocked: boolean; label: string }) {
  return (
    <button
      type="submit"
      disabled={pending || blocked}
      className="w-full rounded-lg bg-accent px-4 py-2.5 text-sm font-medium text-on-accent transition hover:bg-accent-hover disabled:cursor-not-allowed disabled:opacity-50"
    >
      {pending ? "Procesando…" : label}
    </button>
  );
}

/** A number field's change: undefined keeps it, null clears it. */
function changedNumber(value: string | null | undefined): number | null | undefined {
  return typeof value === "string" ? Number(value) : value;
}
