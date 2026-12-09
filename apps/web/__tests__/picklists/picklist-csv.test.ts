import { describe, expect, it } from "vitest";
import { messages } from "@/lib/i18n/es-MX";
import {
  PICKLIST_CSV_COLUMNS,
  PICKLIST_CSV_MAX_BYTES,
  PICKLIST_CSV_MAX_ROWS,
  guardFormula,
  issuesToCsv,
  toCsv,
  unguardFormula,
} from "@/lib/picklists/csv";
import { parsePicklistCsv } from "@/lib/picklists/csv-import";

// D65 (PR 4c): the CSV's pure part and the parser, before the database.
const c = messages.picklistsPage.csv;
const t = messages.picklistsPage.errors;
const HEADER = PICKLIST_CSV_COLUMNS.join(",");
const enc = (text: string) => new TextEncoder().encode(text);
const file = (...rows: string[]) => enc([HEADER, ...rows].join("\r\n") + "\r\n");
const row = (cells: Partial<Record<(typeof PICKLIST_CSV_COLUMNS)[number], string>> = {}) =>
  PICKLIST_CSV_COLUMNS.map(
    (name) =>
      cells[name] ??
      ({
        picklist_code: "test_country",
        external_code: "AA",
        "label_es-MX": "País A",
        "label_en-US": "",
        sort_order: "10",
        status: "active",
        effective_start: "2026-01-01",
        effective_end: "",
        parent_external_code: "",
      } as Record<string, string>)[name],
  ).join(",");

describe("formula guard (D65: cells that start with = + - @ tab or CR)", () => {
  it.each(["=SUM(A1)", "+1", "-1", "@x", "\tx", "\rx"])("prefixes %j with ' and reads it back unchanged", (cell) => {
    expect(guardFormula(cell)).toBe(`'${cell}`);
    expect(unguardFormula(guardFormula(cell))).toBe(cell);
  });

  it("leaves other cells alone, an apostrophe included", () => {
    for (const cell of ["México", "'hola", "a=b", "", "1-2"]) {
      expect(guardFormula(cell)).toBe(cell);
      expect(unguardFormula(cell)).toBe(cell);
    }
  });

  it("is reversible for a cell that already starts with ' before a formula character", () => {
    expect(guardFormula("'=x")).toBe("''=x");
    expect(unguardFormula("''=x")).toBe("'=x");
  });
});

describe("toCsv (RFC 4180, CRLF, BOM)", () => {
  it("quotes commas, quotes and line breaks, doubles quotes, and guards formulas", () => {
    const csv = toCsv(["a", "b"], [["x,y", 'di "hola"'], ["=1+1", "línea\nnueva"]]);
    expect(csv).toBe('﻿a,b\r\n"x,y","di ""hola"""\r\n\'=1+1,"línea\nnueva"\r\n');
  });

  it("writes the error report with line, column and message, the whole file's line empty", () => {
    const csv = issuesToCsv([
      { line: 3, column: "status", message: "El estado es active o inactive." },
      { line: null, column: "", message: "=no es fórmula" },
    ]);
    expect(csv).toBe("﻿linea,columna,mensaje\r\n3,status,El estado es active o inactive.\r\n,,'=no es fórmula\r\n");
  });
});

describe("parsePicklistCsv", () => {
  it("reads a valid file with several picklists, in order, with its hash", () => {
    const read = parsePicklistCsv(file(row(), row({ picklist_code: "test_state", external_code: "AA-1", parent_external_code: "AA", "label_en-US": "State" })));
    expect(read.ok).toBe(true);
    if (!read.ok) return;
    expect(read.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(read.rows).toEqual([
      expect.objectContaining({ line: 2, picklistCode: "test_country", externalCode: "AA", labels: { "es-MX": "País A" }, sortOrder: 10, effectiveEnd: null, parentCode: null }),
      expect.objectContaining({ line: 3, picklistCode: "test_state", externalCode: "AA-1", labels: { "es-MX": "País A", "en-US": "State" }, parentCode: "AA" }),
    ]);
  });

  it("accepts and drops the UTF-8 BOM", () => {
    const bytes = new Uint8Array([0xef, 0xbb, 0xbf, ...file(row())]);
    const read = parsePicklistCsv(bytes);
    expect(read.ok).toBe(true);
  });

  it("reads RFC 4180 quoting: commas, doubled quotes and a line break inside a cell (a label cannot hold one)", () => {
    const read = parsePicklistCsv(file(row({ "label_es-MX": '"Coma, y ""comillas"""' })));
    expect(read.ok && read.rows[0]?.labels["es-MX"]).toBe('Coma, y "comillas"');
    const broken = parsePicklistCsv(file(row({ "label_es-MX": '"dos\nlíneas"' }), row({ external_code: "BB" })));
    expect(broken).toEqual({ ok: false, issues: [{ line: 2, column: "label_es-MX", message: t.labelInvalid }] });
  });

  it("removes the export's formula guard", () => {
    const read = parsePicklistCsv(file(row({ "label_es-MX": "'-Otro" })));
    expect(read.ok && read.rows[0]?.labels["es-MX"]).toBe("-Otro");
  });

  it("keeps an external code byte for byte (no trim)", () => {
    const read = parsePicklistCsv(file(row({ external_code: " Mexicana " })));
    expect(read.ok && read.rows[0]?.externalCode).toBe(" Mexicana ");
  });

  it("refuses a file over 1 MB before parsing it, and takes one of exactly 1 MB", () => {
    expect(parsePicklistCsv(new Uint8Array(PICKLIST_CSV_MAX_BYTES + 1))).toEqual({ ok: false, issues: [{ line: null, column: "", message: c.tooLarge }] });
    // LF line ends, then empty lines up to the limit (skipped by the parser).
    const base = enc(`${HEADER}\n${row()}\n`);
    const exact = new Uint8Array(PICKLIST_CSV_MAX_BYTES);
    exact.set(base);
    exact.fill(0x0a, base.length);
    expect(parsePicklistCsv(exact).ok).toBe(true);
  });

  it("takes 5,000 rows and refuses 5,001, without reading past them", () => {
    const rows = (n: number) => Array.from({ length: n }, (_, i) => row({ external_code: `C${i}` }));
    expect(parsePicklistCsv(file(...rows(PICKLIST_CSV_MAX_ROWS))).ok).toBe(true);
    // A broken quote after row 5,001 is never reached: the answer is the row count.
    const over = file(...rows(PICKLIST_CSV_MAX_ROWS + 1), '"roto');
    expect(parsePicklistCsv(over)).toEqual({ ok: false, issues: [{ line: null, column: "", message: c.tooManyRows }] });
  });

  it("refuses a file that is not UTF-8, an empty one and a header without rows", () => {
    expect(parsePicklistCsv(new Uint8Array([0x61, 0xff, 0x62]))).toEqual({ ok: false, issues: [{ line: null, column: "", message: c.notUtf8 }] });
    expect(parsePicklistCsv(new Uint8Array())).toEqual({ ok: false, issues: [{ line: null, column: "", message: c.empty }] });
    expect(parsePicklistCsv(enc(`${HEADER}\r\n`))).toEqual({ ok: false, issues: [{ line: null, column: "", message: c.noRows }] });
  });

  it("refuses another header, or D65's in another order", () => {
    const swapped = PICKLIST_CSV_COLUMNS.slice().reverse().join(",");
    expect(parsePicklistCsv(enc(`${swapped}\r\n${row()}\r\n`))).toEqual({ ok: false, issues: [{ line: 1, column: "", message: c.badHeader }] });
  });

  it("reports a broken quote on its line", () => {
    expect(parsePicklistCsv(file(row(), 'test_country,"BB"x,a,,1,active,2026-01-01,,'))).toEqual({
      ok: false,
      issues: [{ line: 3, column: "", message: c.badQuotes }],
    });
  });

  it("an unclosed quote is reported on the line where it opens, past quoted line breaks and blank lines", () => {
    const text = [
      PICKLIST_CSV_COLUMNS.join(","),
      'test_country,AA,"Uno ""dos""",,1,active,2026-01-01,,',
      "",
      'test_country,BB,"Sin cerrar,,1,active,2026-01-01,,',
      "test_country,CC,c,,1,active,2026-01-01,,",
      "",
    ].join("\r\n");
    expect(parsePicklistCsv(new TextEncoder().encode(text))).toEqual({ ok: false, issues: [{ line: 4, column: "", message: c.unclosedQuote }] });
    const lf = ["h", 'a,"b', "c", 'd"', 'e,"f'].join("\n");
    expect(parsePicklistCsv(new TextEncoder().encode(lf))).toMatchObject({ ok: false, issues: [{ line: 5, message: c.unclosedQuote }] });
  });

  it("counts a CRLF inside a quoted cell as one line, so the rows after it keep their lines", () => {
    // Line 2 holds a label that spans lines 2 and 3 (refused: a label has no line breaks); the next row starts on line 4.
    const read = parsePicklistCsv(file(row({ "label_es-MX": '"Uno\r\ndos"' }), row({ external_code: "BB", sort_order: "x" })));
    expect(read).toEqual({
      ok: false,
      issues: [
        { line: 2, column: "label_es-MX", message: t.labelInvalid },
        { line: 4, column: "sort_order", message: t.invalidSortOrder },
      ],
    });
  });

  it("refuses a day the calendar does not have, which Date.parse would roll over", () => {
    const read = parsePicklistCsv(
      file(
        row({ external_code: "A1", effective_start: "2026-02-31" }),
        row({ external_code: "A2", effective_start: "2025-02-29" }),
        row({ external_code: "A3", effective_start: "2024-02-29", effective_end: "2026-04-31" }),
      ),
    );
    expect(read).toEqual({
      ok: false,
      issues: [
        { line: 2, column: "effective_start", message: t.invalidDate },
        { line: 3, column: "effective_start", message: t.invalidDate },
        { line: 4, column: "effective_end", message: t.invalidDate },
      ],
    });
  });

  it("reports every problem of every row, with its line and column, in Spanish", () => {
    const read = parsePicklistCsv(
      file(
        row({ picklist_code: "Mal", sort_order: "x", status: "borrado" }),
        row({ external_code: "", effective_start: "2026-13-01" }),
        "solo,tres,columnas",
        row({ effective_start: "2026-05-01", effective_end: "2026-04-30" }),
        row(),
        row(),
      ),
    );
    expect(read).toEqual({
      ok: false,
      issues: [
        { line: 2, column: "picklist_code", message: t.invalidPicklistCode },
        { line: 2, column: "sort_order", message: t.invalidSortOrder },
        { line: 2, column: "status", message: c.invalidStatus },
        { line: 3, column: "external_code", message: c.codeRequired },
        { line: 3, column: "effective_start", message: t.invalidDate },
        { line: 4, column: "", message: c.columnCount(3) },
        { line: 5, column: "effective_end", message: t.invalidWindow },
        { line: 7, column: "external_code", message: c.duplicateInFile(6) },
      ],
    });
  });
});
