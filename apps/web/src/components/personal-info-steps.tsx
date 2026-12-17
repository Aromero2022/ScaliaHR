"use client";

import * as m from "motion/react-m";
import { useEffect, useRef, useState, useTransition, type FormEvent, type ReactNode } from "react";
import { createPersonalInfoChange, type EcCurrentCodes, type PersonalInfoResult } from "@/app/(protected)/employees/[id]/actions";
import { DateStatus, HeldReason, useFocusKept, useKeptEdits } from "@/components/action-date";
import { Button } from "@/components/ui/button";
import { InputField, ReadOnlyField, SelectField } from "@/components/ui/field";
import { useMotionOn } from "@/components/ui/motion";
import { messages } from "@/lib/i18n/es-MX";
import { fullReload } from "@/lib/navigation/full-reload";
import { picklistOf } from "@/lib/picklists/bindings";
import { reasonsKey } from "@/lib/event-reasons/forms";
import { choicesOn, type CurrentCode, type FormPicklists } from "@/lib/picklists/form";
import { changedField } from "@/lib/ec/changed-field";
import { EC_FORM_KEYS, ecFieldView, type EcFieldView } from "@/lib/ec/form-config";
import { fieldMode, type FieldAccess, type FieldMode } from "@/lib/ec/field-access";
import type { ObjectConfig } from "@/lib/mdf/config";
import {
  PERSONAL_INFO_STEPS,
  firstStepWithError,
  type PersonalInfoField,
  type PersonalInfoFieldErrors,
} from "@/lib/personal-info-steps";

// 9c PR 6d (D51): "Actualizar información personal" in three steps. All the
// steps stay mounted (the others hidden) so what was typed is kept. Each step
// change moves the focus to the step's title; a step only goes forward when
// its own fields are valid, with the errors next to each field and a count of
// them in an alert region. On save the Server Action validates the whole
// object with zod; its errors take the form back to the first step that has
// one, and any other failure shows in a second alert region.
// The step that appears slides in with motion/react. With
// prefers-reduced-motion, or before the animation features load, it has no
// start state at all, so it is painted where it ends, in its first frame.
// D65 (PR 4b): gender, marital status, nationality, country and the reason are
// lists from the Picklist Center: each offers the values valid on the
// effective date chosen in step 1, and the record's current code (even one no
// longer offered, like a legacy «Mexicana») is selected as it is.
// D66 (PR 5e): each field's label, whether it shows and whether it is
// required are the tenant's published configuration of the element
// (ec_personal_information); a hidden field is not sent, so the record keeps
// its value. The layout stays the platform's.
// D73: RBP decides on top of that. A field the person may edit is a control; one they see but may not
// edit shows its value in force, read only, and is not sent; one they may not see is not in the form, and
// a step left with no field they see is skipped. The database carries the values of the read-only and the
// hidden fields.

/** D73: a field absent is one the actor does not see (or one the record does not have). */
export interface PersonalInfoValues {
  firstName?: string;
  lastName?: string;
  middleName?: string;
  dateOfBirth?: string;
  nationalId?: string;
  taxId?: string;
  phone?: string;
  personalEmail?: string;
  addressLine1?: string;
  addressLine2?: string;
  city?: string;
  state?: string;
  postalCode?: string;
  country?: string;
  emergencyContactName?: string;
  emergencyContactPhone?: string;
}

interface PersonalInfoStepsProps {
  employeeId: string;
  /** D42: today's date (YYYY-MM-DD) in the tenant's time zone. */
  today: string;
  current: PersonalInfoValues | null;
  /** D45: the dialog's lists could not be loaded; nothing can be sent. */
  blocked: boolean;
  /** D65 (PR 4b): the EC picklists' active values with their validity. */
  picklists: FormPicklists;
  /** The current record's picklist codes and labels. */
  currentCodes: EcCurrentCodes;
  /** D66 (PR 5e): the published configuration of the element (the platform's when none is published). */
  config: ObjectConfig;
  /** D73: the fields the actor sees and edits over the person. */
  access: FieldAccess | null;
  /** PR B of PR 127: the date the values shown are in force on; the fields start again from them when it changes. */
  shownOn: string;
  /** PR B: the effective date's value changed (the dialog reads the values in force on it). */
  onDateChange: (value: string) => void;
  /** PR B: until when a change on the date applies, or that the values on it are loading. */
  dateHint?: string;
  /** PR B: the date is before the person's first record, or the values on it could not be read. */
  dateError?: string;
  /** PR B: the values shown are not yet the ones in force on the date in the field; nothing is saved. */
  held: boolean;
  /** PR B: why nothing is saved while `held`, shown by the last step's button (the date is on the first step). */
  heldReason?: string;
  /** PR B: what a screen reader hears when the values on another date arrive. */
  announced: string;
}

const t = messages.personalInfoForm;
const f = messages.fields;
const pf = messages.picklistFields;
const STEP_VARIANTS = { shown: { opacity: 1, y: 0 }, away: { opacity: 0, y: 8 } };
/** Each form field's element field code (the effective date is the form's own). */
const FIELD_CODES = Object.fromEntries(Object.entries(EC_FORM_KEYS.ec_personal_information).map(([code, key]) => [key, code])) as Partial<
  Record<PersonalInfoField, string>
>;
const DANGER_NOTE = "rounded-lg border border-danger-line bg-danger-subtle px-4 py-2 text-sm text-danger-fg";

type Control = HTMLInputElement | HTMLSelectElement;

/** The browser's verdict on one control, in the form's words. */
function controlError(control: Control): string | null {
  if (control.validity.valueMissing) return t.required;
  if (control.validity.typeMismatch) return t.invalidEmail;
  return null;
}

export function PersonalInfoSteps({
  employeeId,
  today,
  current,
  blocked,
  picklists,
  currentCodes,
  config,
  access,
  shownOn,
  onDateChange,
  dateHint,
  dateError,
  held,
  heldReason,
  announced,
}: PersonalInfoStepsProps) {
  const formRef = useRef<HTMLFormElement>(null);
  const titleRefs = useRef<(HTMLHeadingElement | null)[]>([]);
  const [step, setStep] = useState(0);
  // Bumped on every step change, including a return to the same step, so the title takes the focus.
  const [focusRequest, setFocusRequest] = useState(0);
  const [errors, setErrors] = useState<PersonalInfoFieldErrors>({});
  const [summary, setSummary] = useState("");
  const [saved, setSaved] = useState<string | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const [isPending, startTransition] = useTransition();
  // The effective date the lists offer their values on (step 1's date).
  const [date, setDate] = useState(today);
  // What the person picked in each list, kept listed if a new date leaves it out (choicesOn).
  const [chosen, setChosen] = useState<Partial<Record<PersonalInfoField, string>>>({});
  const motionOn = useMotionOn();

  useEffect(() => {
    if (focusRequest > 0) titleRefs.current[step]?.focus();
  }, [focusRequest, step]);

  function goTo(index: number) {
    setStep(index);
    setFocusRequest((n) => n + 1);
  }

  function control(field: PersonalInfoField): Control | null {
    const element = formRef.current?.elements.namedItem(field);
    return element instanceof HTMLInputElement || element instanceof HTMLSelectElement ? element : null;
  }

  /** Checks one step's fields with the browser's validity; true when the step can go on. */
  function checkStep(index: number): boolean {
    const found: PersonalInfoFieldErrors = {};
    for (const field of steps[index].fields) {
      const input = control(field);
      // PR B of PR 127: a date before the first record (or whose values could not be read) stops the step too.
      const message = (input ? controlError(input) : null) ?? (field === "startDate" ? (dateError ?? null) : null);
      if (message) found[field] = message;
    }
    const failed = Object.keys(found) as PersonalInfoField[];
    setErrors((all) => {
      const next = { ...all };
      for (const field of steps[index].fields) delete next[field];
      return { ...next, ...found };
    });
    setSummary(failed.length > 0 ? t.stepErrors(failed.length) : "");
    if (failed.length > 0) control(failed[0])?.focus();
    return failed.length === 0;
  }

  /** How the configuration shows a field: its label, visible and required. */
  function view(field: PersonalInfoField): EcFieldView {
    const code = FIELD_CODES[field];
    return code ? ecFieldView(config, code) : { label: field, visible: true, required: false };
  }

  /** D73: how RBP shows a field; the effective date and the reason are the form's own. */
  function mode(field: PersonalInfoField): FieldMode {
    const code = FIELD_CODES[field];
    return code && code !== "event_reason" ? fieldMode(access, code) : "edit";
  }

  // D73: the steps with a field the person sees. The date and the reason are the form's own, outside RBP, so
  // the first and the last step stay while the configuration shows them.
  const steps = PERSONAL_INFO_STEPS.filter((s) => s.fields.some((name) => view(name).visible && mode(name) !== "hidden"));
  const last = steps.length - 1;

  /** A field's value in force on the date shown, as the form starts it (a list's code; the country MX by default). */
  function inForce(field: PersonalInfoField): string {
    if (field === "gender" || field === "maritalStatus" || field === "nationality") return currentCodes[field]?.code ?? "";
    if (field === "country") return currentCodes.country?.code ?? "MX";
    return current?.[field as keyof PersonalInfoValues] ?? "";
  }
  // PR B of PR 127: what the person changed stays when the form shows the values in force on another date. The
  // date and the reason are the form's own and are never mounted again.
  const starts = Object.fromEntries(
    PERSONAL_INFO_STEPS.flatMap((s) => s.fields)
      .filter((name) => name !== "startDate" && name !== "eventReason")
      .map((name) => [name, inForce(name)]),
  );
  const edits = useKeptEdits(starts);
  const keepFocus = useFocusKept(formRef, shownOn);
  /** A field's React key: mounted again, with its new start, when the date shown changes. */
  const keyOf = (name: PersonalInfoField) => (name === "eventReason" ? name : `${name}@${shownOn}`);

  function value(form: FormData, field: PersonalInfoField): string | undefined {
    const text = form.get(field);
    return typeof text === "string" && text !== "" ? text : undefined;
  }

  /**
   * PR 127: a field the form shows starts from the record in force: left as it started it sends nothing
   * (the server keeps the value in force), emptied it is cleared.
   */
  function shown(form: FormData, field: PersonalInfoField): string | null | undefined {
    // A field the configuration hides is not in the form, nor (D73) one the person may not edit: it sends
    // nothing and keeps its value.
    if (!view(field).visible || mode(field) !== "edit") return undefined;
    const initial =
      field === "gender" || field === "maritalStatus" || field === "nationality"
        ? currentCodes[field]?.code
        : current?.[field as keyof PersonalInfoValues];
    return changedField(form, field, initial);
  }

  function save() {
    if (held) return;
    const form = new FormData(formRef.current ?? undefined);
    setFailure(null);
    startTransition(async () => {
      let result: PersonalInfoResult;
      try {
        result = await createPersonalInfoChange({
          userId: employeeId,
          startDate: value(form, "startDate") ?? "",
          // D73: sent only by whoever may edit them (then they are required); the values in force stay otherwise.
          firstName: mode("firstName") === "edit" ? (value(form, "firstName") ?? "") : undefined,
          lastName: mode("lastName") === "edit" ? (value(form, "lastName") ?? "") : undefined,
          middleName: shown(form, "middleName"),
          dateOfBirth: shown(form, "dateOfBirth"),
          gender: shown(form, "gender"),
          maritalStatus: shown(form, "maritalStatus"),
          nationality: shown(form, "nationality"),
          nationalId: shown(form, "nationalId"),
          taxId: shown(form, "taxId"),
          phone: shown(form, "phone"),
          personalEmail: shown(form, "personalEmail"),
          addressLine1: shown(form, "addressLine1"),
          addressLine2: shown(form, "addressLine2"),
          city: shown(form, "city"),
          state: shown(form, "state"),
          postalCode: shown(form, "postalCode"),
          country: mode("country") === "edit" ? (value(form, "country") ?? "") : undefined,
          emergencyContactName: shown(form, "emergencyContactName"),
          emergencyContactPhone: shown(form, "emergencyContactPhone"),
          eventReason: value(form, "eventReason") ?? "",
        });
      } catch {
        // The action threw (network failure, server crash).
        setFailure(t.saveFailed);
        return;
      }
      if (result.success) {
        // D66 (PR 5h): a reason with a workflow sends the change for approval instead of writing it.
        const msg = result.data.pending ? messages.ecPending.personalSent : t.saved;
        setSaved(msg);
        // D59 (PR 7): the action renders the profile again no more; a full load shows the change, and the
        // message is said once it has loaded (fullReload), not torn down by the reload.
        fullReload(msg);
        return;
      }
      if ("fieldErrors" in result) {
        setErrors(result.fieldErrors);
        setSummary(result.error);
        goTo(firstStepWithError(result.fieldErrors, steps) ?? last);
        return;
      }
      setFailure(result.error);
    });
  }

  function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    // After a save, nothing more is sent while the saved message shows.
    if (blocked || isPending || saved || !checkStep(step)) return;
    if (step < last) goTo(step + 1);
    else save();
  }

  /** D73: a field the person sees but may not edit: its value in force, read only, with its error if any. */
  const readOnly = (name: PersonalInfoField, label: string, shownValue: string | undefined, type?: "date") => (
    <ReadOnlyField
      key={keyOf(name)}
      label={label}
      value={shownValue}
      type={type}
      empty={messages.ecFields.readOnlyEmpty}
      hint={messages.ecFields.readOnlyHint}
      error={errors[name]}
    />
  );

  // A field as the configuration shows it (nothing when hidden), with its label and its required.
  const field = (name: PersonalInfoField, extra: { type?: string; defaultValue?: string } = {}) => {
    const { label, visible, required } = view(name);
    if (!visible || mode(name) === "hidden") return null;
    if (mode(name) === "read") return readOnly(name, label, extra.defaultValue, extra.type === "date" ? "date" : undefined);
    return (
      <InputField key={keyOf(name)} name={name} label={label} error={errors[name]} type={extra.type ?? "text"} required={required} defaultValue={edits.value(name)} />
    );
  };

  // A list of the Picklist Center, offering the values valid on the effective date. Labels are React text only.
  const list = (name: PersonalInfoField, picklist: string, selected: CurrentCode | undefined, extra: { defaultCode?: string } = {}) => {
    const { label, visible, required } = view(name);
    if (!visible || mode(name) === "hidden") return null;
    if (mode(name) === "read") return readOnly(name, label, selected?.label);
    const choices = choicesOn(picklists[picklist], date, selected, chosen[name]);
    return (
      <SelectField
        key={keyOf(name)}
        name={name}
        label={label}
        // D66 (PR 5c): an empty reason list cannot be sent; the field says why.
        hint={name === "eventReason" && choices.length === 0 ? messages.eventReasons.noneOffered : undefined}
        error={errors[name]}
        required={required}
        defaultValue={edits.value(name) ?? selected?.code ?? extra.defaultCode ?? ""}
        onChange={(e) => {
          const code = e.target.value;
          setChosen((prev) => ({ ...prev, [name]: code }));
        }}
      >
        <option value="">{pf.choose}</option>
        {choices.map((choice) => (
          <option key={choice.code} value={choice.code}>
            {choice.label}
          </option>
        ))}
      </SelectField>
    );
  };

  const fields: Record<PersonalInfoField, () => ReactNode> = {
    startDate: () => (
      <InputField
        key="startDate"
        name="startDate"
        label={f.effectiveDate}
        hint={dateHint}
        error={errors.startDate ?? dateError}
        type="date"
        required
        defaultValue={today}
        onChange={(e) => {
          if (/^\d{4}-\d{2}-\d{2}$/.test(e.target.value)) setDate(e.target.value);
          // PR B of PR 127: a date error of the step's check goes with the date; the dialog says the new one.
          setErrors((all) => {
            const next = { ...all };
            delete next.startDate;
            return next;
          });
          onDateChange(e.target.value);
        }}
      />
    ),
    firstName: () => field("firstName", { defaultValue: current?.firstName }),
    middleName: () => field("middleName", { defaultValue: current?.middleName }),
    lastName: () => field("lastName", { defaultValue: current?.lastName }),
    gender: () => list("gender", picklistOf("ec_personal_information", "gender"), currentCodes.gender),
    maritalStatus: () => list("maritalStatus", picklistOf("ec_personal_information", "marital_status"), currentCodes.maritalStatus),
    // Decision 5: a nationality is a country; a legacy text shows as the earlier value.
    nationality: () => list("nationality", picklistOf("ec_personal_information", "nationality"), currentCodes.nationality),
    dateOfBirth: () => field("dateOfBirth", { type: "date", defaultValue: current?.dateOfBirth }),
    nationalId: () => field("nationalId", { defaultValue: current?.nationalId }),
    taxId: () => field("taxId", { defaultValue: current?.taxId }),
    phone: () => field("phone", { type: "tel", defaultValue: current?.phone }),
    personalEmail: () => field("personalEmail", { type: "email", defaultValue: current?.personalEmail }),
    emergencyContactName: () => field("emergencyContactName", { defaultValue: current?.emergencyContactName }),
    emergencyContactPhone: () => field("emergencyContactPhone", { type: "tel", defaultValue: current?.emergencyContactPhone }),
    addressLine1: () => field("addressLine1", { defaultValue: current?.addressLine1 }),
    addressLine2: () => field("addressLine2", { defaultValue: current?.addressLine2 }),
    city: () => field("city", { defaultValue: current?.city }),
    state: () => field("state", { defaultValue: current?.state }),
    postalCode: () => field("postalCode", { defaultValue: current?.postalCode }),
    country: () => list("country", picklistOf("ec_personal_information", "country"), currentCodes.country, { defaultCode: "MX" }),
    eventReason: () => list("eventReason", reasonsKey("personal"), undefined),
  };

  return (
    <form ref={formRef} onSubmit={onSubmit} onChange={edits.onChange} onFocus={keepFocus} noValidate className="space-y-5">
      {/* Live regions stay in the page and only their text changes, so screen readers announce it (4.1.3).
          One wrapper, so the empty ones add no gap. */}
      <div>
        <div role="alert" className={summary ? `${DANGER_NOTE} mb-2 last:mb-0` : undefined}>
          {summary}
        </div>
        <div role="alert" className={failure ? `${DANGER_NOTE} mb-2 last:mb-0` : undefined}>
          {failure}
        </div>
        <div role="status" className={saved ? "rounded-lg border border-success-line bg-success-subtle px-4 py-2 text-sm text-success-fg" : undefined}>
          {saved}
        </div>
      </div>

      {steps.map((s, index) => (
        <m.div
          key={s.id}
          data-step={s.id}
          hidden={index !== step}
          {...(motionOn ? { initial: false, animate: index === step ? "shown" : "away", variants: STEP_VARIANTS } : {})}
          className="space-y-5"
        >
          <h3
            ref={(el) => {
              titleRefs.current[index] = el;
            }}
            tabIndex={-1}
            className="text-base font-semibold text-fg focus:outline-none focus-visible:ring-2 focus-visible:ring-focus"
          >
            {t.stepTitle(index + 1, steps.length, s.title)}
          </h3>
          {s.fields.map((name) => fields[name]())}
        </m.div>
      ))}

      <div className="flex items-center justify-between gap-3">
        {step > 0 ? (
          <Button
            variant="secondary"
            onClick={() => {
              setSummary("");
              goTo(step - 1);
            }}
            disabled={isPending || saved !== null}
          >
            {t.back}
          </Button>
        ) : (
          <span />
        )}
        <Button type="submit" loading={isPending} disabled={blocked || saved !== null || (step === last && held)}>
          {step < last ? t.next : t.save}
        </Button>
      </div>
      {step === last && <HeldReason text={heldReason} />}
      {/* PR B of PR 127: last, so the regions above stay the form's first. */}
      <DateStatus text={announced} />
    </form>
  );
}
