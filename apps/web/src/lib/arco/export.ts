import { createHash } from "crypto";
import { z } from "zod";
import { formatInstant } from "@/lib/format/dates";
import { messages } from "@/lib/i18n/es-MX";
import { DEFAULT_DISPLAY_PREFERENCES, type DisplayPreferences } from "@/lib/preferences/display";

// The file of an ARCO «acceso» request (D10), from what export_user_data()
// returns. Its other sections go as the database has them; `preferences`, what
// each person keeps for themself (D18, D59, D62), becomes «preferencias», with
// the texts of the screens where they chose it.

const code = z.string();

/**
 * The structure is required: a missing part is an error, never an incomplete
 * file. A code is any text, so one that no longer has a name (a retired tool)
 * does not stop the delivery.
 */
const Preferences = z.strictObject({
  display: z
    .strictObject({ theme: code, contrast: code, fontSize: code, density: code, motion: code, transparency: code } satisfies Record<keyof DisplayPreferences, typeof code>)
    .nullable(),
  notifications: z.array(z.strictObject({ event_type: code, channel: code, enabled: z.boolean() })),
  favorite_tools: z.array(z.strictObject({ tool_id: code, created_at: z.string(), deleted_at: z.string().nullable() })),
});
/** The other sections only have to be there. The file keeps this order: the one jsonb gives them (shorter keys first). */
const Exported = z.looseObject({
  user: z.looseObject({}),
  exported_at: z.string(),
  preferences: Preferences,
  compensation: z.array(z.unknown()),
  job_information: z.array(z.unknown()),
  personal_information: z.array(z.unknown()),
});

const t = messages.arco.exportFile;

/** What a screen has for a code, if it has something. */
function textOf<T>(texts: Readonly<Record<string, T>>, value: string): T | undefined {
  return Object.hasOwn(texts, value) ? texts[value] : undefined;
}

/** Only what the person chose, with «Sin elegir» where they chose nothing: a default is never shown as theirs. */
function preferencesSection({ display, notifications, favorite_tools }: z.infer<typeof Preferences>, timeZone: string) {
  const { fields } = messages.appearance;
  const { events, channels, options } = messages.notifications;
  // The row keeps the six values together: one equal to the default is one the person left as it was, or reset.
  const chosen = (Object.keys(fields) as (keyof DisplayPreferences)[])
    .filter((field) => display && display[field] !== DEFAULT_DISPLAY_PREFERENCES[field])
    .map((field) => [fields[field].legend, textOf(fields[field].options, display![field]) ?? display![field]]);
  const day = (value: string | null) => (value === null ? null : formatInstant(value, timeZone, { withTime: false }));
  const orNotChosen = <T>(list: T[]) => (list.length ? list : t.notChosen);
  return {
    apariencia: chosen.length ? Object.fromEntries(chosen) : t.notChosen,
    avisos: orNotChosen(
      notifications.map((n) => ({
        aviso: textOf(events, n.event_type)?.name ?? n.event_type,
        canal: textOf(channels, n.channel) ?? n.channel,
        elección: n.enabled ? options.on : options.off,
      })),
    ),
    herramientas_favoritas: orNotChosen(
      favorite_tools.map((f) => ({
        herramienta: textOf(messages.adminCenter.tools, f.tool_id)?.name ?? f.tool_id,
        marcada: day(f.created_at),
        quitada: day(f.deleted_at),
      })),
    ),
  };
}

/** The file to deliver and its SHA-256. Throws when a section of export_user_data() is missing. */
export function arcoExportFile(data: unknown, timeZone: string): { json: string; hash: string } {
  const { preferences, ...sections } = Exported.parse(data);
  const json = JSON.stringify({ ...sections, preferencias: preferencesSection(preferences, timeZone) }, null, 2);
  return { json, hash: createHash("sha256").update(json).digest("hex") };
}
