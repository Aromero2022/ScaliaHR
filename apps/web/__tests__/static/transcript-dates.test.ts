// D44 (Phase 11): the only text a screen reader's transcript may not keep as said is the moment that changes by itself
// on «Tomar acción» and «Mis pendientes». These cases hold that rule narrow: what the app prints there becomes a
// marker, and nothing else is touched, on those screens or on any other.
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { formatDateOnly, formatInstant } from "@/lib/format/dates";
import { MOMENT_MARKER, SCREENS_WITH_A_MOMENT, withStableMoments } from "../e2e/support/transcript-dates";

const TRANSCRIPTS = path.join(__dirname, "..", "..", "..", "..", "scripts", "a11y", "transcripts");
const committed = readdirSync(TRANSCRIPTS).filter((file) => file.endsWith(".txt")).map((file) => ({ name: file.slice(0, -4), text: readFileSync(path.join(TRANSCRIPTS, file), "utf8") }));
const ZONE = "America/Mexico_City";

describe("the moments of a screen reader's transcript", () => {
  it("«Tomar acción»: the moment a request was received", () => {
    expect(withStableMoments("tomar-accion", "  Recibida el 29 dic 2026, 11:08 a.m.\n")).toBe(`  Recibida el ${MOMENT_MARKER}\n`);
  });

  it("«Mis pendientes»: the row, the cell and its text", () => {
    const said = "  row, Ausencia Pendiente 29 dic 2026, 3:08 p.m. Abrir: Ausencia\n  cell, 29 dic 2026, 3:08 p.m.\n  29 dic 2026, 3:08 p.m.\n";
    expect(withStableMoments("mis-pendientes", said)).toBe(`  row, Ausencia Pendiente ${MOMENT_MARKER} Abrir: Ausencia\n  cell, ${MOMENT_MARKER}\n  ${MOMENT_MARKER}\n`);
  });

  it("what the app prints in every month and every hour of the day", () => {
    for (let month = 0; month < 12; month += 1) {
      for (let hour = 0; hour < 24; hour += 1) {
        const printed = formatInstant(new Date(Date.UTC(2027, month, 1 + hour, hour, month * 5)), ZONE);
        expect(withStableMoments("mis-pendientes", printed), printed).toBe(MOMENT_MARKER);
      }
    }
  });

  it.each([
    ["a day without a time", formatDateOnly("2026-12-29")],
    ["an effective date", "Vigente desde 2020-01-01"],
    ["a count", "36 empleados, 1 a 25"],
    ["another order", "dic 29 2026, 3:08 p.m."],
    ["the month in full", "29 diciembre 2026, 3:08 p.m."],
    ["a 24-hour time", "29 dic 2026, 15:08"],
    ["a day that does not exist", "32 dic 2026, 3:08 p.m."],
    ["another space before p.m.", "29 dic 2026, 3:08\u00A0p.m."],
    ["a time alone", "3:08 p.m."],
    ["an hour past 12", "29 dic 2026, 13:08 p.m."],
    ["a minute past 59", "29 dic 2026, 3:75 p.m."],
    ["p.m. without its dots", "29 dic 2026, 3:08 pm"],
    ["a month with a capital", "29 Dic 2026, 3:08 p.m."],
    ["a four-letter September", "29 sept 2026, 3:08 p.m."],
    ["a year of another century", "29 dic 1926, 3:08 p.m."],
    ["two spaces", "29 dic 2026,  3:08 p.m."],
    ["a letter right before", "x29 dic 2026, 3:08 p.m."],
    ["a day with a zero before", "09 dic 2026, 3:08 p.m."],
    ["an hour with a zero before", "29 dic 2026, 03:08 p.m."],
    ["a minute of one digit", "29 dic 2026, 3:8 p.m."],
    ["a month that is not one", "29 abc 2026, 3:08 p.m."],
    ["other characters for the dots", "29 dic 2026, 3:08 pxmx"],
    ["no comma", "29 dic 2026 3:08 p.m."],
    ["a letter right after", "29 dic 2026, 3:08 p.m.x"],
  ])("leaves %s as said", (_what, said) => {
    for (const name of SCREENS_WITH_A_MOMENT) expect(withStableMoments(name, said)).toBe(said);
  });

  it("only two screens have a moment", () => {
    expect(SCREENS_WITH_A_MOMENT).toEqual(["tomar-accion", "mis-pendientes"]);
  });

  it("leaves every other transcript as said, a moment included", () => {
    const others = committed.filter(({ name }) => !SCREENS_WITH_A_MOMENT.includes(name));
    expect(others.length).toBe(committed.length - SCREENS_WITH_A_MOMENT.length);
    for (const { name, text } of others) {
      const said = `${text}  29 dic 2026, 3:08 p.m.\n`;
      expect(withStableMoments(name, said), name).toBe(said);
    }
  });

  it("the repository's two transcripts say the marker and no moment", () => {
    for (const name of SCREENS_WITH_A_MOMENT) {
      const text = committed.find((transcript) => transcript.name === name)?.text ?? "";
      expect(text, name).toContain(MOMENT_MARKER);
      expect(withStableMoments(name, text), name).toBe(text);
    }
  });
});
