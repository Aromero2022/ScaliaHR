// D66 (Phase 11, PR 5e): the three EC dialogs («Cambio de puesto», «Cambio de
// compensación», «Actualizar información personal») under the tenant's
// published configuration of their element: each field's label, whether it
// shows, and whether it is required. Their layout stays the platform's (order
// applies in «Gestionar datos» only). The position, the manager and the pay
// frequency are platform columns of the element, outside the configuration
// until Position Management (Phase 14). No zod and no I/O: the dialogs import
// it.
import { baseConfig, configLabel, type ObjectConfig } from "@/lib/mdf/config";
import { mdfFieldLabel } from "@/lib/mdf/labels";
import type { MdfElementField } from "@/lib/mdf/registry";

export type EcElementCode = "ec_job_information" | "ec_compensation" | "ec_personal_information";

type FormKeys<E extends EcElementCode> = { readonly [F in Extract<MdfElementField, { object: E }>["code"]]: string };

/** Each element field's key in its dialog and its Server Action; a field the registry adds does not compile until it has one. */
export const EC_FORM_KEYS = {
  ec_job_information: {
    job_title: "jobTitle",
    department: "departmentId",
    job_classification: "jobClassificationId",
    location: "locationId",
    event_reason: "eventReason",
  },
  ec_compensation: {
    base_salary: "baseSalary",
    currency: "currency",
    bonus_target: "bonusTargetPct",
    pay_group: "payGroup",
    event_reason: "eventReason",
  },
  ec_personal_information: {
    first_name: "firstName",
    middle_name: "middleName",
    last_name: "lastName",
    date_of_birth: "dateOfBirth",
    gender: "gender",
    marital_status: "maritalStatus",
    nationality: "nationality",
    national_id: "nationalId",
    tax_id: "taxId",
    phone: "phone",
    personal_email: "personalEmail",
    address_line1: "addressLine1",
    address_line2: "addressLine2",
    city: "city",
    state: "state",
    postal_code: "postalCode",
    country: "country",
    emergency_contact_name: "emergencyContactName",
    emergency_contact_phone: "emergencyContactPhone",
    event_reason: "eventReason",
  },
} as const satisfies { [E in EcElementCode]: FormKeys<E> };

/** The dialog key of an element field, or undefined for a code the element does not have. */
export function ecFormKey(element: EcElementCode, fieldCode: string): string | undefined {
  return (EC_FORM_KEYS[element] as Readonly<Record<string, string>>)[fieldCode];
}

/** The configurations of the three dialogs, as the server read them (or the platform's, where none is published). */
export interface EcFormConfigs {
  job: ObjectConfig;
  compensation: ObjectConfig;
  personal: ObjectConfig;
}

export const BASE_EC_FORM_CONFIGS: EcFormConfigs = {
  job: baseConfig("ec_job_information"),
  compensation: baseConfig("ec_compensation"),
  personal: baseConfig("ec_personal_information"),
};

export interface EcFieldView {
  label: string;
  visible: boolean;
  required: boolean;
}

/** How a dialog shows a field: the tenant's label (else the platform's), and its visible and required. */
export function ecFieldView(config: ObjectConfig, fieldCode: string): EcFieldView {
  const setting = config.fields[fieldCode];
  return {
    label: configLabel(config, fieldCode, mdfFieldLabel(config.object, fieldCode)),
    visible: setting?.visible ?? true,
    required: setting?.required ?? false,
  };
}
