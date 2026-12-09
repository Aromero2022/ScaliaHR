// D66 (Phase 11 PR 5c, decision 10): which reasons each EC form offers, by
// the event of the reason (a value of the system picklist ec_event). Safe for
// the browser: no zod, no server-only.
//
// The database accepts in each EC table the reasons of more events than a
// form offers (ec_event_reason_events(): HIRE, REHIRE and TERMINATION arrive
// with Phase 14's forms); the Server Actions refuse a reason outside the
// form's events (reasonRefusal, in the employee profile's actions), and the
// database refuses one outside the table's (ec.event_not_allowed).

/** The eight events, the closed values of ec_event. */
export const EC_EVENTS = ["HIRE", "REHIRE", "JOB_CHANGE", "PROMOTION", "TRANSFER", "DATA_CHANGE", "PAY_CHANGE", "TERMINATION"] as const;
export type EcEvent = (typeof EC_EVENTS)[number];

/** The events whose reasons each form offers. */
export const EVENT_REASON_FORMS = {
  job: ["JOB_CHANGE", "PROMOTION", "TRANSFER", "DATA_CHANGE"],
  compensation: ["PAY_CHANGE", "PROMOTION", "JOB_CHANGE", "DATA_CHANGE"],
  personal: ["DATA_CHANGE"],
} as const satisfies Record<string, readonly EcEvent[]>;
export type EventReasonForm = keyof typeof EVENT_REASON_FORMS;

/** The EC table each form writes. */
export const EVENT_REASON_FORM_TABLE = {
  job: "ec_job_information",
  compensation: "ec_compensation",
  personal: "ec_personal_information",
} as const satisfies Record<EventReasonForm, string>;

/** The key under which a form's reasons travel with the forms' picklists (FormPicklists). */
export function reasonsKey(form: EventReasonForm): `event_reason:${EventReasonForm}` {
  return `event_reason:${form}`;
}

/** Whether a reason of `event` belongs in `form`. */
export function eventFitsForm(form: EventReasonForm, event: EcEvent | null): boolean {
  return event !== null && (EVENT_REASON_FORMS[form] as readonly EcEvent[]).includes(event);
}
