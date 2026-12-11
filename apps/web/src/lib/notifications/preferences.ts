// D59 (Phase 10, PR 4): the notices a person gets, by event and channel, and
// the company's defaults. Reads go through the session's Supabase client, so
// RLS shows each person only their own rows and the company's. Writes go
// through prisma_app in a transaction that carries the session's claims (as
// the workflow engine does), so the same policies apply: a person writes only
// their own rows; the defaults need admin.manage_notifications (edit; D66, PR 5f). Only the
// column `enabled` is ever updated, which is all the role may update.
import "server-only";
import { z } from "zod";
import {
  CRITICAL_NOTIFICATION_EVENTS,
  EDITABLE_NOTIFICATION_EVENTS,
  NOTIFICATION_CHANNELS,
  NOTIFICATION_EVENTS,
  type EditableNotificationEvent,
  type NotificationChannel,
  type NotificationEvent,
} from "@scaliahr/email/notification-events";
import { prisma } from "@/lib/db/tenant-client";
import { createClient } from "@/lib/supabase/server";

/** The notices a person or the company may turn off: all but the critical one. */
export type EditableEvent = EditableNotificationEvent;

/** A person's choice: what the company says, or their own. */
export type PersonChoice = "company" | "on" | "off";
/** The company's default: on or off. */
export type CompanyChoice = "on" | "off";

type ByChannel<T> = Record<NotificationChannel, T>;
export type Preferences = {
  /** What the company gives each notice: on unless it turned it off. */
  company: Record<NotificationEvent, ByChannel<boolean>>;
  /** The person's own choice, "company" when they have none. */
  person: Record<NotificationEvent, ByChannel<PersonChoice>>;
};

const Row = z.object({
  user_id: z.guid().nullable(),
  event_type: z.enum(NOTIFICATION_EVENTS),
  channel: z.enum(NOTIFICATION_CHANNELS),
  enabled: z.boolean().nullable(),
});

function matrix<T>(value: T): Record<NotificationEvent, ByChannel<T>> {
  return Object.fromEntries(NOTIFICATION_EVENTS.map((event) => [event, { email: value, push: value }])) as Record<
    NotificationEvent,
    ByChannel<T>
  >;
}

/** The company's defaults and the person's own choices; a failed read is an error, never "all on" (D45). */
export async function loadPreferences(userId: string): Promise<{ data: Preferences; error: null } | { data: null; error: unknown }> {
  const supabase = await createClient();
  const columns = "user_id, event_type, channel, enabled";
  const [company, own] = await Promise.all([
    supabase.from("notification_preferences").select(columns).is("user_id", null),
    supabase.from("notification_preferences").select(columns).eq("user_id", userId),
  ]);
  if (company.error) return { data: null, error: company.error };
  if (own.error) return { data: null, error: own.error };
  const rows = z.array(Row).safeParse([...(company.data ?? []), ...(own.data ?? [])]);
  if (!rows.success) return { data: null, error: rows.error };

  const data: Preferences = { company: matrix(true), person: matrix<PersonChoice>("company") };
  for (const row of rows.data) {
    if (row.user_id === null) {
      data.company[row.event_type][row.channel] = row.enabled !== false;
    } else if (row.user_id === userId && row.enabled !== null) {
      data.person[row.event_type][row.channel] = row.enabled ? "on" : "off";
    }
  }
  return { data, error: null };
}

const editableEvent = z.enum(NOTIFICATION_EVENTS).exclude([...CRITICAL_NOTIFICATION_EVENTS]);
const channel = z.enum(NOTIFICATION_CHANNELS);

function choices<C extends z.ZodType<string>>(choice: C) {
  return z
    .array(z.object({ eventType: editableEvent, channel, choice }).strict())
    .min(1)
    .max(EDITABLE_NOTIFICATION_EVENTS.length * NOTIFICATION_CHANNELS.length)
    .refine((items) => new Set(items.map((i) => `${i.eventType}:${i.channel}`)).size === items.length, {
      message: "each notice and channel once",
    });
}

/** A person's choices: the critical notice is not among them (zod), and the database refuses it too. */
export const PersonChoices = choices(z.enum(["company", "on", "off"]));
export const CompanyChoices = choices(z.enum(["on", "off"]));
export type PersonChoicesInput = z.infer<typeof PersonChoices>;
export type CompanyChoicesInput = z.infer<typeof CompanyChoices>;

/** The session: the auth user (the JWT's sub) and their tenant. */
type Session = { authUserId: string; tenantId: string };

/** A person's choices, or the company's defaults (which have no "as the company" choice). */
export type PreferencesChange = { target: "person"; items: PersonChoicesInput } | { target: "company"; items: CompanyChoicesInput };

/**
 * Saves the person's choices or the company's defaults in one statement under
 * the session's claims: the database takes the tenant and the person from
 * them, never from the caller. "company" as a person's choice stores NULL:
 * back to what the company says. Throws the database's error; the caller
 * turns it into a safe message (D27).
 */
export async function savePreferences(session: Session, change: PreferencesChange): Promise<void> {
  const claims = JSON.stringify({ sub: session.authUserId, tenant_id: session.tenantId, role: "authenticated" });
  const forPerson = change.target === "person";
  const items: { eventType: EditableEvent; channel: NotificationChannel; choice: PersonChoice }[] = change.items;
  const events = items.map((i) => i.eventType);
  const channels = items.map((i) => i.channel);
  const enabled = items.map((i) => (i.choice === "company" ? null : i.choice === "on"));
  await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT set_config('request.jwt.claims', ${claims}, true)`;
    await tx.$executeRaw`
      INSERT INTO public.notification_preferences (tenant_id, user_id, event_type, channel, enabled)
      SELECT public.requesting_tenant_id(), CASE WHEN ${forPerson} THEN public.current_app_user_id() END,
             x.event_type, x.channel::public.notification_channel, x.enabled
      FROM unnest(${events}::text[], ${channels}::text[], ${enabled}::boolean[]) AS x(event_type, channel, enabled)
      ON CONFLICT (tenant_id, user_id, event_type, channel) DO UPDATE SET enabled = EXCLUDED.enabled`;
  });
}
