// D65 (Phase 11, PR 4c): the Picklist Center's CSV, the pure part that the
// browser and the server share (no zod, no I/O): the columns, the limits,
// the formula guard and the writer, which the export and the error report
// both use. The parser is csv-parse, on the server (csv-import.ts).

/** The columns, in this order, of an import, an export and nothing else (D65). */
export const PICKLIST_CSV_COLUMNS = [
  "picklist_code",
  "external_code",
  "label_es-MX",
  "label_en-US",
  "sort_order",
  "status",
  "effective_start",
  "effective_end",
  "parent_external_code",
] as const;
export type PicklistCsvColumn = (typeof PICKLIST_CSV_COLUMNS)[number];

/** 1 MB, the largest file an import reads: 1,048,576 bytes, checked before parsing. */
export const PICKLIST_CSV_MAX_BYTES = 1_048_576;
/** The most rows (after the header) an import reads; parsing stops past it. */
export const PICKLIST_CSV_MAX_ROWS = 5_000;

/** The error report's columns. */
export const PICKLIST_CSV_REPORT_COLUMNS = ["linea", "columna", "mensaje"] as const;

/**
 * One problem of an import, where it is: the file's line (1 = the header;
 * null for the whole file) and the column ("" for the whole row or file).
 */
export interface PicklistCsvIssue {
  line: number | null;
  column: PicklistCsvColumn | "";
  message: string;
}

// A spreadsheet reads a cell that starts with one of these as a formula. The
// optional run of apostrophes makes the guard reversible: a cell that already
// starts with ' before one of them gets one more, so an export read back by
// an import gives the same text, byte for byte.
const FORMULA_LIKE = /^'*[=+\-@\t\r]/;

/** The cell as written to a file: prefixed with ' when a spreadsheet would read it as a formula. */
export function guardFormula(cell: string): string {
  return FORMULA_LIKE.test(cell) ? `'${cell}` : cell;
}

/** The cell as read from a file: the ' that guardFormula added, removed (only that one). */
export function unguardFormula(cell: string): string {
  return cell.startsWith("'") && FORMULA_LIKE.test(cell.slice(1)) ? cell.slice(1) : cell;
}

// RFC 4180: a field with a comma, a quote or a line break is quoted, and its quotes doubled.
function quoted(cell: string): string {
  return /[",\r\n]/.test(cell) ? `"${cell.replace(/"/g, '""')}"` : cell;
}

/**
 * A CSV file (RFC 4180, CRLF), every cell formula-guarded, starting with the
 * UTF-8 byte order mark so a spreadsheet opens it as UTF-8. An import accepts
 * and removes the mark.
 */
export function toCsv(header: readonly string[], rows: readonly (readonly string[])[]): string {
  const line = (cells: readonly string[]) => cells.map((cell) => quoted(guardFormula(cell))).join(",");
  return `\uFEFF${[line(header), ...rows.map(line)].join("\r\n")}\r\n`;
}

/** The error report of a refused import, as a CSV file (line, column, message); D66's objects (PR 5b) use it too. */
export function issuesToCsv(issues: readonly { line: number | null; column: string; message: string }[]): string {
  return toCsv(
    PICKLIST_CSV_REPORT_COLUMNS,
    issues.map((issue) => [issue.line === null ? "" : String(issue.line), issue.column, issue.message]),
  );
}
