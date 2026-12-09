// D66 (Phase 11, PR 5b): the names the screens show for the registry's
// objects and fields. Typed by the registry: a field added by a migration
// (and generated) does not compile until it has its label in es-MX.ts.
import { messages } from "@/lib/i18n/es-MX";
import type { MdfField, MdfObjectCode } from "./registry";

type FieldLabels = { [O in MdfObjectCode]: { [F in Extract<MdfField, { object: O }>["code"]]: string } };

const FIELD_LABELS: FieldLabels = messages.mdf.fields;

export function mdfFieldLabel(object: MdfObjectCode, field: string): string {
  return (FIELD_LABELS[object] as Record<string, string>)[field] ?? field;
}

export function mdfObjectName(object: MdfObjectCode): { one: string; many: string } {
  return messages.mdf.objects[object];
}
