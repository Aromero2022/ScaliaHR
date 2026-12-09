// D66 (Phase 11 PR 5c): reading the tenant's event reasons (object
// «Motivo del evento»), per request (D64's option A): no cache between
// requests, React's cache() within one. Every member of the tenant reads them
// (RLS); one PostgREST request and one indexed query.
//
// Two answers from the same read, as the picklists' (lib/picklists/read.ts):
// what each EC form offers (the active reasons of the form's events, with
// their validity, so the form offers those valid on the date the person
// chose) and the label of a stored code whatever its status (an unknown code
// as it is).
import "server-only";
import { cache } from "react";
import { z } from "zod";
import { queryErrorMessage } from "@/lib/errors/query-error";
import { labelIn, PICKLIST_LOCALES, toPicklistLocale, type Labels } from "@/lib/picklists/model";
import type { FormPicklists } from "@/lib/picklists/form";
import { createClient } from "@/lib/supabase/server";
import { EVENT_REASON_FORMS, eventFitsForm, reasonsKey, type EventReasonForm } from "./forms";

const DATE = /^\d{4}-\d{2}-\d{2}$/;

const reasonRow = z.object({
  code: z.string(),
  name: z.string(),
  event: z.string().nullable(),
  status: z.enum(["active", "inactive"]),
  effective_start: z.string().regex(DATE),
  effective_end: z.string().regex(DATE).nullable(),
  event_reason_labels: z.array(z.object({ locale: z.string(), label: z.string() })),
});

export interface EventReason {
  code: string;
  event: string | null;
  status: "active" | "inactive";
  effectiveStart: string;
  effectiveEnd: string | null;
  labels: Labels;
}

interface ReasonsRead {
  reasons: EventReason[];
  /** D45: the request id message when they could not be read. */
  error: string | null;
}

const readReasons = cache(async (): Promise<ReasonsRead> => {
  const supabase = await createClient();
  const { data, error } = await supabase
    .from("event_reasons")
    .select("code, name, event, status, effective_start, effective_end, event_reason_labels(locale, label)")
    .order("code");
  if (error) return { reasons: [], error: await queryErrorMessage("event_reasons.read", error) };
  let rows: z.infer<typeof reasonRow>[];
  try {
    rows = z.array(reasonRow).parse(data);
  } catch (parseError) {
    return { reasons: [], error: await queryErrorMessage("event_reasons.read_shape", parseError) };
  }
  return {
    reasons: rows.map((r) => {
      const labels: Labels = {};
      for (const l of r.event_reason_labels) {
        if ((PICKLIST_LOCALES as readonly string[]).includes(l.locale)) labels[l.locale as keyof Labels] = l.label;
      }
      // name mirrors the es-MX label; it stands in should the label not come back.
      labels["es-MX"] ??= r.name;
      return { code: r.code, event: r.event, status: r.status, effectiveStart: r.effective_start, effectiveEnd: r.effective_end, labels };
    }),
    error: null,
  };
});

export interface EventReasonsRead {
  /** By reasonsKey(form): the active reasons of the form's events, with their validity, by label. */
  values: FormPicklists;
  /** The label of any stored reason code, whatever its status; an unknown code as it is. */
  label: (code: string) => string;
  error: string | null;
}

export async function getEventReasons(locale?: string | null): Promise<EventReasonsRead> {
  const { reasons, error } = await readReasons();
  const loc = toPicklistLocale(locale);
  const byCode = new Map(reasons.map((r) => [r.code, r]));
  const values: FormPicklists = {};
  for (const form of Object.keys(EVENT_REASON_FORMS) as EventReasonForm[]) {
    values[reasonsKey(form)] = reasons
      .filter((r) => r.status === "active" && eventFitsForm(form, r.event))
      .map((r) => ({ code: r.code, label: labelIn(r.labels, loc, r.code), start: r.effectiveStart, end: r.effectiveEnd }))
      .sort((a, b) => a.label.localeCompare(b.label, "es-MX") || a.code.localeCompare(b.code));
  }
  const label = (code: string) => {
    const reason = byCode.get(code);
    return reason ? labelIn(reason.labels, loc, code) : code;
  };
  return { values, label, error };
}
