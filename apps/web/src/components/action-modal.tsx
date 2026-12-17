"use client";

import { fullReload } from "@/lib/navigation/full-reload";
import { useEffect, useId, useRef, useState, useTransition, type ReactNode, type Ref } from "react";
import { Dialog } from "@/components/ui/dialog";
import { PersonalInfoSteps, type PersonalInfoValues } from "@/components/personal-info-steps";
import { DateStatus, HeldReason, useFocusKept, useKeptEdits, useOptionsOnDate } from "@/components/action-date";
import { changedField } from "@/lib/ec/changed-field";
import { ecFieldView, type EcFormConfigs } from "@/lib/ec/form-config";
import { fieldMode, type EcFormAccess, type FieldMode } from "@/lib/ec/field-access";
import {
  createJobChange,
  createCompensationChange,
  type ActionOptions,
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
  /**
   * D73: what RBP lets the actor see and edit in each form. An editable field is a control; one they see but
   * may not edit shows its value in force, read only, and is not sent; one they may not see is not in the
   * dialog. Null: they may not write that block, and its form is not offered.
   */
  access: EcFormAccess;
  /** PR B of PR 127: where a change on the dialog's date stands in each block's history; null as `access`. */
  periods: ActionOptions["periods"];
};

type FormOptions = Omit<ActionModalProps, "employeeId" | "today" | "employeeName" | "loadError">;

/** The options read for another date, as the form takes them. */
function formOptions({ employeeName: _name, current, ...options }: ActionOptions): FormOptions {
  return { ...options, currentCodes: current };
}

const FREQUENCIES = [
  { id: "monthly", label: "Mensual" },
  { id: "biweekly", label: "Quincenal" },
  { id: "weekly", label: "Semanal" },
  { id: "annual", label: "Anual" },
];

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

/**
 * Rendered only while the dialog is open, so each opening starts without feedback, on today's date, with the
 * options the menu read for it.
 */
function ActionForm({ action, employeeId, today, loadError = null, ...opened }: Omit<ActionModalProps, "employeeName"> & { action: ActionKind }) {
  const [isPending, startTransition] = useTransition();
  // PR B of PR 127: the values in force on the dialog's date, read again when it changes.
  const shownOn = useOptionsOnDate(employeeId, today);
  const { positions, departments, jobClassifications, managers, locations, currentJob, currentPay, currentPersonal, picklists, currentCodes, configs, access, periods } =
    shownOn.options ? formOptions(shownOn.options) : opened;
  // D65 (PR 4b): the effective date the lists offer their values on.
  const [date, setDate] = useState(today);
  const onDate = (value: string) => {
    if (/^\d{4}-\d{2}-\d{2}$/.test(value)) setDate(value);
    shownOn.dateChanged(value);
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
        defaultValue={edits.value(name) ?? selected?.code ?? extra.defaultCode}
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
  // D73: each field's mode, by its column.
  const jm = (column: string) => fieldMode(access.job, column);
  const pm = (column: string) => fieldMode(access.compensation, column);
  // A list the configuration hides is not in the form, nor (D73) one the actor may not edit: it sends nothing
  // and the record keeps its value. A read-only field has no name, so it is never in the form's data.
  const kept = (shown: boolean, form: FormData, name: string, initial: string | number | null | undefined) =>
    shown ? changedField(form, name, initial) : undefined;
  // D73: the actor may not write this block of the person's records; the dialog says so and offers no form.
  const formAccess = action === "job" ? access.job : action === "compensation" ? access.compensation : access.personal;
  const notPermitted = !loadError && formAccess === null;
  // PR B of PR 127: until when a change on the date shown applies, or that the date is before the first record
  // (nothing can be sent then); said once the values on the date in the field are read.
  const period = action === "job" ? periods.job : action === "compensation" ? periods.compensation : periods.personal;
  // The values shown are the ones in force on the date in the field (a read on its way, a failed one or a date
  // still being typed are not).
  const settled = shownOn.onFieldDate && !shownOn.reloading && !shownOn.error;
  // The first record's start when the date is before it.
  const firstStart = settled && period?.beforeFirst ? period.until.nextStart : null;
  const dateHint = shownOn.reloading
    ? messages.ecFields.reloading
    : settled && period?.until && !period.beforeFirst
      ? messages.ecFields.appliesUntil(period.until.lastDay, period.until.nextStart)
      : undefined;
  const dateError = shownOn.error ?? (firstStart ? messages.ecFields.beforeFirstRecord(firstStart) : undefined);
  // Nothing is sent while the values shown are not the ones in force on the date in the field.
  const held = !settled || firstStart !== null;
  // Said by the button that sends (HeldReason): why it waits.
  const heldReason = held ? (dateError ?? dateHint ?? messages.ecFields.dateIncomplete) : undefined;
  // What a screen reader hears when the values on another date arrive (polite, 4.1.3).
  const announced = shownOn.reloading
    ? messages.ecFields.reloading
    : (shownOn.error ?? (shownOn.options && settled ? [messages.ecFields.reloaded, dateError ?? dateHint].filter(Boolean).join(" ") : ""));
  // PR B: each field as the form starts it on the date shown; what the person changed stays on another date.
  const starts: Record<string, string> =
    action === "job"
      ? {
          jobTitle: currentJob?.jobTitle ?? "",
          positionId: currentJob?.positionId ?? "",
          departmentId: currentJob?.departmentId ?? "",
          jobClassificationId: currentJob?.jobClassificationId ?? "",
          managerId: currentJob?.managerId ?? "",
          locationId: currentJob?.locationId ?? "",
        }
      : action === "compensation"
        ? {
            baseSalary: numberText(currentPay?.baseSalary) ?? "",
            currency: currentCodes.currency?.code ?? "MXN",
            payFrequency: currentPay?.frequency ?? "monthly",
            bonusTargetPct: numberText(currentPay?.bonusTargetPct) ?? "",
            payGroup: currentCodes.payGroup?.code ?? "",
          }
        : {};
  const edits = useKeptEdits(starts);
  const formRef = useRef<HTMLFormElement>(null);
  const keepFocus = useFocusKept(formRef, shownOn.on);
  /** D73: a field as its mode shows it: the control, its value in force read only, or nothing. */
  const byMode = (mode: FieldMode, label: string, value: string | null | undefined, control: () => ReactNode) =>
    mode === "edit" ? control() : mode === "read" ? <ReadOnlyField label={label} value={value} /> : null;
  // A value in force the lists cannot name shows as such, never as its id.
  const optionLabel = (options: SelectOption[], id: string | null | undefined) =>
    id ? (options.find((o) => o.id === id)?.label ?? messages.ecFields.currentNotListed) : undefined;

  async function handleJobSubmit(form: FormData) {
    if (loadError || notPermitted || held) return;
    setFeedback(null);
    startTransition(async () => {
      const result = await createJobChange({
        userId: employeeId,
        startDate: form.get("startDate") as string,
        // D73: sent only by whoever may edit it (then it is required); the value in force stays otherwise.
        jobTitle: jm("job_title") === "edit" ? (form.get("jobTitle") as string) : undefined,
        // PR 127: a list left as it started sends nothing, and the server keeps the value in force.
        positionId: kept(jm("position_id") === "edit", form, "positionId", currentJob?.positionId),
        departmentId: kept(job("department").visible && jm("department_id") === "edit", form, "departmentId", currentJob?.departmentId),
        jobClassificationId: kept(
          job("job_classification").visible && jm("job_classification_id") === "edit",
          form,
          "jobClassificationId",
          currentJob?.jobClassificationId,
        ),
        managerId: kept(jm("manager_id") === "edit", form, "managerId", currentJob?.managerId),
        locationId: kept(job("location").visible && jm("location_id") === "edit", form, "locationId", currentJob?.locationId),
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
    if (loadError || notPermitted || held) return;
    setFeedback(null);
    startTransition(async () => {
      const result = await createCompensationChange({
        userId: employeeId,
        startDate: form.get("startDate") as string,
        // D73: sent only by whoever may edit them (then they are required); the values in force stay otherwise.
        baseSalary: pm("base_salary") === "edit" ? Number(form.get("baseSalary")) : undefined,
        currency: pm("currency") === "edit" ? (form.get("currency") as string) : undefined,
        // Left as it started (also on a record without one) it keeps the frequency in force.
        payFrequency: (kept(pm("frequency") === "edit", form, "payFrequency", currentPay?.frequency ?? "monthly") ?? undefined) as
          | "monthly"
          | "biweekly"
          | "weekly"
          | "annual"
          | undefined,
        bonusTargetPct: changedNumber(
          kept(pay("bonus_target").visible && pm("bonus_target") === "edit", form, "bonusTargetPct", currentPay?.bonusTargetPct),
        ),
        payGroup: kept(pay("pay_group").visible && pm("pay_group") === "edit", form, "payGroup", currentCodes.payGroup?.code),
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
      {notPermitted && (
        <div role="alert" className="mb-4 rounded-lg border border-danger-line bg-danger-subtle px-4 py-2 text-sm text-danger-fg">
          {messages.ecFields.formNotPermitted}
        </div>
      )}

      {/* Live regions stay in the page and only their text changes, so screen readers announce it (4.1.3). The personal
          information form has its own (PersonalInfoSteps). */}
      {action !== "personal" && !notPermitted && (
        <>
          <div role="alert" className={feedback && !feedback.ok ? "mb-4 rounded-lg border border-danger-line bg-danger-subtle px-4 py-2 text-sm text-danger-fg" : undefined}>
            {feedback && !feedback.ok ? (feedback.field ? messages.personalInfoForm.fixFields : feedback.msg) : null}
          </div>
          <div role="status" className={feedback?.ok ? "mb-4 rounded-lg border border-success-line bg-success-subtle px-4 py-2 text-sm text-success-fg" : undefined}>
            {feedback?.ok ? feedback.msg : null}
          </div>
        </>
      )}

      {action === "job" && !notPermitted && (
        <form ref={formRef} action={handleJobSubmit} onChange={edits.onChange} onFocus={keepFocus} className="space-y-4">
          <InputField name="startDate" label="Fecha Efectiva" type="date" defaultValue={today} required onChange={onDate} hint={dateHint} error={dateError} />
          {/* PR 127: the form starts from the record in force on its date (PR B: mounted again on another date,
              with what the person changed); an empty list chosen clears its field. */}
          <div key={shownOn.on} aria-busy={shownOn.reloading || undefined} className="space-y-4">
          {byMode(jm("job_title"), job("job_title").label, currentJob?.jobTitle, () => (
            <InputField name="jobTitle" label={job("job_title").label} required defaultValue={edits.value("jobTitle")} />
          ))}
          {/* Position and manager are platform columns, outside the configuration (D66, PR 5e). */}
          {byMode(jm("position_id"), "Posición", optionLabel(positions, currentJob?.positionId), () => (
            <SelectField name="positionId" label="Posición" options={positions} defaultValue={edits.value("positionId")} />
          ))}
          {job("department").visible &&
            byMode(jm("department_id"), job("department").label, optionLabel(departments, currentJob?.departmentId), () => (
              <SelectField
                name="departmentId"
                label={job("department").label}
                required={job("department").required}
                options={departments}
                defaultValue={edits.value("departmentId")}
              />
            ))}
          {job("job_classification").visible &&
            byMode(jm("job_classification_id"), job("job_classification").label, optionLabel(jobClassifications, currentJob?.jobClassificationId), () => (
              <SelectField
                name="jobClassificationId"
                label={job("job_classification").label}
                required={job("job_classification").required}
                options={jobClassifications}
                defaultValue={edits.value("jobClassificationId")}
              />
            ))}
          {byMode(jm("manager_id"), "Manager", optionLabel(managers, currentJob?.managerId), () => (
            <SelectField name="managerId" label="Manager" options={managers} defaultValue={edits.value("managerId")} />
          ))}
          {job("location").visible &&
            byMode(jm("location_id"), job("location").label, optionLabel(locations, currentJob?.locationId), () => (
              <SelectField
                name="locationId"
                label={job("location").label}
                required={job("location").required}
                options={locations}
                defaultValue={edits.value("locationId")}
              />
            ))}
          </div>
          {list("eventReason", job("event_reason").label, reasonsKey("job"), undefined, { required: true })}
          <SubmitButton pending={isPending} blocked={!!loadError || !!feedback?.ok || held} label="Registrar Cambio" />
          <HeldReason text={heldReason} />
          <DateStatus text={announced} />
        </form>
      )}

      {action === "compensation" && !notPermitted && (
        <form ref={formRef} action={handleCompSubmit} onChange={edits.onChange} onFocus={keepFocus} className="space-y-4">
          <InputField name="startDate" label="Fecha Efectiva" type="date" defaultValue={today} required onChange={onDate} hint={dateHint} error={dateError} />
          <div key={shownOn.on} aria-busy={shownOn.reloading || undefined} className="space-y-4">
          {byMode(pm("base_salary"), pay("base_salary").label, numberText(currentPay?.baseSalary), () => (
            <InputField name="baseSalary" label={pay("base_salary").label} type="number" required defaultValue={edits.value("baseSalary")} />
          ))}
          <div className="grid grid-cols-2 gap-3">
            {byMode(pm("currency"), pay("currency").label, currentCodes.currency?.label, () =>
              list("currency", pay("currency").label, picklistOf("ec_compensation", "currency"), currentCodes.currency, { required: true, defaultCode: "MXN" }),
            )}
            {byMode(pm("frequency"), "Frecuencia", optionLabel(FREQUENCIES, currentPay?.frequency), () => (
              <SelectField name="payFrequency" label="Frecuencia" options={FREQUENCIES} defaultValue={edits.value("payFrequency")} />
            ))}
          </div>
          {pay("bonus_target").visible &&
            byMode(pm("bonus_target"), pay("bonus_target").label, numberText(currentPay?.bonusTargetPct), () => (
              <InputField
                name="bonusTargetPct"
                label={pay("bonus_target").label}
                type="number"
                required={pay("bonus_target").required}
                defaultValue={edits.value("bonusTargetPct")}
              />
            ))}
          {pay("pay_group").visible &&
            byMode(pm("pay_group"), pay("pay_group").label, currentCodes.payGroup?.label, () =>
              list("payGroup", pay("pay_group").label, picklistOf("ec_compensation", "pay_group"), currentCodes.payGroup, { required: pay("pay_group").required }),
            )}
          </div>
          {list("eventReason", pay("event_reason").label, reasonsKey("compensation"), undefined, { required: true })}
          <SubmitButton pending={isPending} blocked={!!loadError || !!feedback?.ok || held} label="Registrar Cambio" />
          <HeldReason text={heldReason} />
          <DateStatus text={announced} />
        </form>
      )}

      {action === "personal" && !notPermitted && (
        // 9c PR 6d: a long form, in steps (D51).
        <PersonalInfoSteps
          employeeId={employeeId}
          today={today}
          current={currentPersonal}
          blocked={!!loadError}
          picklists={picklists}
          currentCodes={currentCodes}
          config={configs.personal}
          access={access.personal}
          shownOn={shownOn.on}
          onDateChange={shownOn.dateChanged}
          dateHint={dateHint}
          dateError={dateError}
          held={held}
          heldReason={heldReason}
          announced={announced}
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
  hint,
  error,
}: {
  name: string;
  label: string;
  type?: string;
  required?: boolean;
  defaultValue?: string;
  onChange?: (value: string) => void;
  /** PR B of PR 127: the effective date's description («Aplica hasta …») and its error, as PicklistSelect's. */
  hint?: string;
  error?: string;
}) {
  const id = useId();
  const describedBy = [hint ? `${id}-hint` : null, error ? `${id}-error` : null].filter(Boolean).join(" ") || undefined;
  return (
    <div>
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
          aria-describedby={describedBy}
          aria-invalid={error ? true : undefined}
          className="w-full rounded-lg border border-control bg-surface-raised px-3 py-2 text-sm text-fg placeholder:text-fg-subtle focus:border-focus focus:outline-none focus:ring-1 focus:ring-focus aria-invalid:border-danger"
        />
      </label>
      {/* The hint and the error are the input's description, not its name: they sit outside the <label>. */}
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

/**
 * D73: a field the person sees but may not edit: its value in force (a list's option name) read only, with
 * no name, so the form never sends it; the hint is its description and says why. It stays in the tab order.
 */
function ReadOnlyField({ label, value }: { label: string; value: string | null | undefined }) {
  const id = useId();
  const blank = value === null || value === undefined || value === "";
  return (
    <div>
      <label htmlFor={id} className="mb-1 block text-xs font-medium uppercase tracking-wider text-fg-subtle">
        {label}
      </label>
      <input
        id={id}
        type="text"
        readOnly
        value={blank ? messages.ecFields.readOnlyEmpty : value}
        aria-describedby={`${id}-hint`}
        className="w-full cursor-default rounded-lg border border-control bg-surface-muted px-3 py-2 text-sm text-fg focus:border-focus focus:outline-none focus:ring-1 focus:ring-focus"
      />
      <span id={`${id}-hint`} className="mt-1 block text-xs text-fg-subtle">
        {messages.ecFields.readOnlyHint}
      </span>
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

/** A number in force as a field's text; nothing when there is none. */
function numberText(value: number | null | undefined): string | undefined {
  return value === null || value === undefined ? undefined : String(value);
}

/** A number field's change: undefined keeps it, null clears it. */
function changedNumber(value: string | null | undefined): number | null | undefined {
  return typeof value === "string" ? Number(value) : value;
}
