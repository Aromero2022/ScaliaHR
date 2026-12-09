// D65 (Phase 11, PR 4c): reads an import's file into rows, or into the list
// of what is wrong with it, before anything touches the database. The bytes
// are UTF-8 (the BOM accepted and dropped), the parser is csv-parse (RFC 4180,
// strict quotes), the header must be D65's, exactly and in order, and parsing
// stops past 5,000 rows. Every row is checked with zod, all of them, so the
// report lists every problem of the file at once.
import "server-only";
import { createHash } from "node:crypto";
import { CsvError, parse } from "csv-parse/sync";
import { z } from "zod";
import { messages } from "@/lib/i18n/es-MX";
import {
  PICKLIST_CSV_COLUMNS,
  PICKLIST_CSV_MAX_BYTES,
  PICKLIST_CSV_MAX_ROWS,
  unguardFormula,
  type PicklistCsvColumn,
  type PicklistCsvIssue,
} from "./csv";
import { PICKLIST_CODE, PICKLIST_STATUSES, dateSchema, labelSchema, optionalLabelSchema, type Labels, type PicklistStatus } from "./model";

const c = messages.picklistsPage.csv;
const t = messages.picklistsPage.errors;

/** One row of a valid file, with its line in the file (1 = the header). */
export interface PicklistCsvRow {
  line: number;
  picklistCode: string;
  /** Not trimmed (a legacy code is its own code); only the export's formula guard (one leading ') is removed, see unguardFormula. */
  externalCode: string;
  labels: Labels & { "es-MX": string };
  sortOrder: number;
  status: PicklistStatus;
  effectiveStart: string;
  effectiveEnd: string | null;
  parentCode: string | null;
}

export type PicklistCsvParse =
  | { ok: true; rows: PicklistCsvRow[]; sha256: string }
  | { ok: false; issues: PicklistCsvIssue[] };

// A stored code, mirroring the database's bound: 1–128 characters, no C0 control characters (legacy codes
// included). The database has the last word (a blank code, C1 controls): such a row fails on its line when written.
const storedCode = z
  .string()
  .min(1, { message: c.codeRequired })
  .max(128, { message: c.codeInvalid })
  .regex(/^[^\u0000-\u001f\u007f]*$/, { message: c.codeInvalid });
const emptyAsNull = (v: unknown) => (v === "" ? null : v);

const CsvRow = z
  .object({
    picklist_code: z.string().regex(PICKLIST_CODE, { message: t.invalidPicklistCode }),
    external_code: storedCode,
    "label_es-MX": labelSchema,
    "label_en-US": optionalLabelSchema,
    sort_order: z
      .string()
      .regex(/^\d{1,6}$/, { message: t.invalidSortOrder })
      .transform(Number)
      .refine((n) => n <= 100000, { message: t.invalidSortOrder }),
    status: z.enum(PICKLIST_STATUSES, { message: c.invalidStatus }),
    effective_start: dateSchema,
    effective_end: z.preprocess(emptyAsNull, dateSchema.nullable()),
    parent_external_code: z.preprocess(emptyAsNull, storedCode.nullable()),
  } satisfies Record<PicklistCsvColumn, z.ZodType>)
  .strict()
  .refine((r) => r.effective_end === null || r.effective_end >= r.effective_start, {
    message: t.invalidWindow,
    path: ["effective_end"],
  });

/** What the person reads for a parser error, by csv-parse's code. */
function parserMessage(error: CsvError): string {
  if (error.code === "CSV_INVALID_CLOSING_QUOTE" || error.code === "CSV_NON_TRIMABLE_CHAR_AFTER_CLOSING_QUOTE") return c.badQuotes;
  if (error.code === "CSV_QUOTE_NOT_CLOSED") return c.unclosedQuote;
  return c.unreadable;
}

/** The line a record starts on: csv-parse counts the line it ends on, and a quoted cell may hold line breaks. */
function startLine(endLine: number, record: readonly string[]): number {
  const breaks = record.reduce((n, cell) => n + (cell.match(/\r\n|\r|\n/g)?.length ?? 0), 0);
  return endLine - breaks;
}

const isBreak = (text: string, i: number) => text[i] === "\n" || (text[i] === "\r" && text[i + 1] !== "\n");

/**
 * The line where the quoted cell still open at the end of the file begins
 * (csv-parse names the line the file ends on, which can be a blank one). RFC
 * 4180: a quote opens a cell only at its start, and "" inside a quoted cell
 * is a quote.
 */
function openQuoteLine(text: string): number {
  let line = 1;
  let opened = 1;
  let quoted = false;
  let cellStart = true;
  for (let i = 0; i < text.length; i++) {
    if (quoted) {
      if (text[i] === '"') {
        if (text[i + 1] === '"') i++;
        else quoted = false;
      } else if (isBreak(text, i)) line++;
      continue;
    }
    if (text[i] === '"' && cellStart) {
      quoted = true;
      opened = line;
    }
    cellStart = text[i] === "," || text[i] === "\r" || text[i] === "\n";
    if (isBreak(text, i)) line++;
  }
  return opened;
}

const sameHeader = (header: readonly string[]) =>
  header.length === PICKLIST_CSV_COLUMNS.length && header.every((name, i) => name === PICKLIST_CSV_COLUMNS[i]);

/**
 * The file's rows, or its issues. `bytes` is the whole file, which the caller
 * has already bounded (PICKLIST_CSV_MAX_BYTES); this checks the bound again so
 * it holds for any caller.
 */
export function parsePicklistCsv(bytes: Uint8Array): PicklistCsvParse {
  const file = (message: string): PicklistCsvParse => ({ ok: false, issues: [{ line: null, column: "", message }] });
  if (bytes.byteLength > PICKLIST_CSV_MAX_BYTES) return file(c.tooLarge);
  if (bytes.byteLength === 0) return file(c.empty);

  let text: string;
  try {
    // fatal: a byte sequence that is not UTF-8 refuses the file instead of becoming U+FFFD. The decoder drops the BOM.
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return file(c.notUtf8);
  }
  if (text.trim() === "") return file(c.empty);
  // One kind of line break: csv-parse counts a CRLF inside a quoted cell as two lines, and every later
  // row's line would drift. No valid cell holds a line break (labels and codes refuse control
  // characters), so this changes no value a row can carry.
  text = text.replace(/\r\n?/g, "\n");

  let records: { record: string[]; info: { lines: number } }[];
  try {
    // With info: true, csv-parse returns { record, info } per record; its typings do not follow the option.
    records = parse(text, {
      bom: true,
      info: true,
      // The header and one row past the limit: enough to know the file is too long, and no more is read.
      to: PICKLIST_CSV_MAX_ROWS + 2,
      skip_empty_lines: true,
      // Each row's own count is checked below, so every short or long row is reported, not only the first.
      relax_column_count: true,
    }) as unknown as { record: string[]; info: { lines: number } }[];
  } catch (error) {
    if (error instanceof CsvError) {
      const line =
        error.code === "CSV_QUOTE_NOT_CLOSED" ? openQuoteLine(text) : typeof error.lines === "number" && error.lines > 0 ? error.lines : null;
      return { ok: false, issues: [{ line, column: "", message: parserMessage(error) }] };
    }
    throw error;
  }

  const [header, ...data] = records;
  if (!header || !sameHeader(header.record)) return { ok: false, issues: [{ line: 1, column: "", message: c.badHeader }] };
  if (data.length > PICKLIST_CSV_MAX_ROWS) return file(c.tooManyRows);
  if (data.length === 0) return file(c.noRows);

  const issues: PicklistCsvIssue[] = [];
  const rows: PicklistCsvRow[] = [];
  const firstLine = new Map<string, number>();
  for (const { record, info } of data) {
    const line = startLine(info.lines, record);
    if (record.length !== PICKLIST_CSV_COLUMNS.length) {
      issues.push({ line, column: "", message: c.columnCount(record.length) });
      continue;
    }
    const cells = Object.fromEntries(PICKLIST_CSV_COLUMNS.map((name, i) => [name, unguardFormula(record[i] ?? "")]));
    const parsed = CsvRow.safeParse(cells);
    if (!parsed.success) {
      for (const issue of parsed.error.issues) {
        const column = PICKLIST_CSV_COLUMNS.find((name) => name === issue.path[0]) ?? "";
        issues.push({ line, column, message: issue.message });
      }
      continue;
    }
    const r = parsed.data;
    const key = `${r.picklist_code}\u0000${r.external_code}`;
    const seen = firstLine.get(key);
    if (seen !== undefined) {
      issues.push({ line, column: "external_code", message: c.duplicateInFile(seen) });
      continue;
    }
    firstLine.set(key, line);
    rows.push({
      line,
      picklistCode: r.picklist_code,
      externalCode: r.external_code,
      labels: r["label_en-US"] === undefined ? { "es-MX": r["label_es-MX"] } : { "es-MX": r["label_es-MX"], "en-US": r["label_en-US"] },
      sortOrder: r.sort_order,
      status: r.status,
      effectiveStart: r.effective_start,
      effectiveEnd: r.effective_end,
      parentCode: r.parent_external_code,
    });
  }
  if (issues.length > 0) return { ok: false, issues };
  return { ok: true, rows, sha256: createHash("sha256").update(bytes).digest("hex") };
}
