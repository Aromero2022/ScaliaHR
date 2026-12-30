// D44 (Phase 11): the one thing in a screen reader's transcript that changes by itself between two runs: when each
// request reached the person's inbox, which the e2e's accounts are given «some hours ago». Only the two screens that
// say it are touched, and only a date and time exactly as the app prints it (lib/format/dates.ts, es-MX): «29 dic
// 2026, 3:08 p.m.». Every part becomes a marker that names it, so the transcript still shows where the reader says a
// date and in what format, and a change of format is a difference. No Playwright here: vitest runs it too.

/** The transcripts that say the moment something arrived. */
export const SCREENS_WITH_A_MOMENT: readonly string[] = ["tomar-accion", "mis-pendientes"];

/** What stands for the date and time in a transcript. */
export const MOMENT_MARKER = "[día] [mes] [año], [hora]:[minutos] [a.m. o p.m.]";

const MOMENT =
  /(?<![\p{L}\d])(?:[1-9]|[12]\d|3[01]) (?:ene|feb|mar|abr|may|jun|jul|ago|sep|oct|nov|dic) 20\d{2}, (?:[1-9]|1[0-2]):[0-5]\d [ap]\.m\.(?!\p{L})/gu;

/** The transcript named `name` with the moments of its screen as markers; any other transcript, as it is. */
export function withStableMoments(name: string, text: string): string {
  return SCREENS_WITH_A_MOMENT.includes(name) ? text.replace(MOMENT, MOMENT_MARKER) : text;
}
