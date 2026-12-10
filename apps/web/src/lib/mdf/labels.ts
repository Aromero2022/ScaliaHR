// D66 (Phase 11, PR 5b): the names the screens show for the registry's
// objects and fields. Typed by the registry: a field added by a migration
// (and generated) does not compile until it has its label in es-MX.ts. Since
// PR 5e the EC elements have theirs too («Configurar Employee Central»).
import { messages } from "@/lib/i18n/es-MX";
import type { MdfConfigurableCode, MdfConfigurableField } from "./config";

type FieldLabels = { [O in MdfConfigurableCode]: { [F in Extract<MdfConfigurableField, { object: O }>["code"]]: string } };

const FIELD_LABELS: FieldLabels = messages.mdf.fields;

/** The platform's label of a field (a tenant's own label is the configuration's: configLabel). */
export function mdfFieldLabel(object: MdfConfigurableCode, field: string): string {
  return (FIELD_LABELS[object] as Record<string, string>)[field] ?? field;
}

export function mdfObjectName(object: MdfConfigurableCode): { one: string; many: string } {
  return messages.mdf.objects[object];
}
