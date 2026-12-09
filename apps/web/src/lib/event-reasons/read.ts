// D66 (Phase 11 PR 5c): reading the tenant's event reasons (object
// «Motivo del evento»), per request (D64's option A): no cache between
// requests, React's cache() within one. Every member of the tenant reads them
// (RLS); one PostgREST request and one indexed query per read.
//
// Two reads, as the picklists' two answers (lib/picklists/read.ts):
// - what each EC form offers (getOfferedEventReasons): only the active
//   reasons of the forms' events, with their validity, so the form offers
//   those valid on the date the person chose;
// - the label of a stored code whatever its status (getEventReasonLabeler),
//   for the profile; an unknown code as it is.
// PostgREST returns at most ROW_CAP rows (max_rows): a read that fills it may
// have lost rows, so it is an error (logged, with the request id), never a
// silently shorter list.
import "server-only";
import { cache } from "react";
import { z } from "zod";
import { queryErrorMessage } from "@/lib/errors/query-error";
import { labelIn, PICKLIST_LOCALES, toPicklistLocale, type Labels } from "@/lib/picklists/model";
import type { FormPicklists } from "@/lib/picklists/form";
import { createClient } from "@/lib/supabase/server";
import { EC_EVENTS, EVENT_REASON_FORMS, eventFitsForm, reasonsKey, type EcEvent, type EventReasonForm } from "./forms";

const DATE = /^\d{4}-\d{2}-\d{2}$/;

const reasonRow = z.object({
  code: z.string(),
  name: z.string(),
  // ec_event's values are closed and the database checks a reason's event against them (picklist_codes_check);
  // one outside EC_EVENTS means the platform added an event the app does not know (the integration test ties the
  // two lists): the read fails with the request id, it does not drop the reason silently.
  event: z.enum(EC_EVENTS).nullable(),
  status: z.enum(["active", "inactive"]),
  effective_start: z.string().regex(DATE),
  effective_end: z.string().regex(DATE).nullable(),
  event_reason_labels: z.array(z.object({ locale: z.string(), label: z.string() })),
});

export interface EventReason {
  code: string;
  event: EcEvent | null;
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

/**
 * PostgREST's max_rows: supabase/config.toml ([api]) does not set it, so it is
 * PostgREST's default, 1000. A deployment that lowers it must lower this too.
 */
const ROW_CAP = 1000;

/** The events some form offers: the offered read asks for these only. */
const FORM_EVENTS: EcEvent[] = [...new Set(Object.values(EVENT_REASON_FORMS).flat())];

type ReasonsScope = "offered" | "all";

const readReasons = cache(async (scope: ReasonsScope): Promise<ReasonsRead> => {
  const supabase = await createClient();
  let query = supabase
    .from("event_reasons")
    .select("code, name, event, status, effective_start, effective_end, event_reason_labels(locale, label)")
    .order("code");
  if (scope === "offered") query = query.eq("status", "active").in("event", FORM_EVENTS);
  const { data, error } = await query;
  if (error) return { reasons: [], error: await queryErrorMessage(`event_reasons.read_${scope}`, error) };
  if ((data?.length ?? 0) >= ROW_CAP) {
    const truncated = new Error(`${data?.length} rows: the cap may have cut the list`);
    return { reasons: [], error: await queryErrorMessage(`event_reasons.read_${scope}_truncated`, truncated) };
  }
  let rows: z.infer<typeof reasonRow>[];
  try {
    rows = z.array(reasonRow).parse(data);
  } catch (parseError) {
    return { reasons: [], error: await queryErrorMessage(`event_reasons.read_${scope}_shape`, parseError) };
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

export interface OfferedEventReasons {
  /** By reasonsKey(form): the active reasons of the form's events, with their validity, by label. */
  values: FormPicklists;
  error: string | null;
}

export async function getOfferedEventReasons(locale?: string | null): Promise<OfferedEventReasons> {
  const { reasons, error } = await readReasons("offered");
  const loc = toPicklistLocale(locale);
  const values: FormPicklists = {};
  for (const form of Object.keys(EVENT_REASON_FORMS) as EventReasonForm[]) {
    values[reasonsKey(form)] = reasons
      .filter((r) => r.status === "active" && eventFitsForm(form, r.event))
      .map((r) => ({ code: r.code, label: labelIn(r.labels, loc, r.code), start: r.effectiveStart, end: r.effectiveEnd }))
      .sort((a, b) => a.label.localeCompare(b.label, "es-MX") || a.code.localeCompare(b.code));
  }
  return { values, error };
}

export interface EventReasonLabeler {
  /** The label of any stored reason code, whatever its status; an unknown code as it is. */
  label: (code: string) => string;
  error: string | null;
}

export async function getEventReasonLabeler(locale?: string | null): Promise<EventReasonLabeler> {
  const { reasons, error } = await readReasons("all");
  const loc = toPicklistLocale(locale);
  const byCode = new Map(reasons.map((r) => [r.code, r]));
  const label = (code: string) => {
    const reason = byCode.get(code);
    return reason ? labelIn(reason.labels, loc, code) : code;
  };
  return { label, error };
}
