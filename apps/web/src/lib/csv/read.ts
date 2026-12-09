// D65 (Phase 11, PR 4c), shared by D66 (PR 5b): the import engine's reading
// half. The bytes are UTF-8 (the BOM accepted and dropped), the parser is
// csv-parse (RFC 4180, strict quotes), the header must be the caller's,
// exactly and in order, and parsing stops past the row limit. Each record
// comes back with the line it starts on, so a report points at the file;
// checking the cells is the caller's (zod, every row, so the report lists
// every problem at once).
import "server-only";
import { createHash } from "node:crypto";
import { CsvError, parse } from "csv-parse/sync";

/** One problem of an import, where it is: the file's line (1 = the header; null for the whole file) and the column ("" for the whole row or file). */
export interface CsvIssue<C extends string = string> {
  line: number | null;
  column: C | "";
  message: string;
}

/** What the person reads for each problem the reader itself finds. */
export interface CsvReadTexts {
  tooLarge: string;
  empty: string;
  notUtf8: string;
  noRows: string;
  badHeader: string;
  tooManyRows: string;
  columnCount: (n: number) => string;
  badQuotes: string;
  unclosedQuote: string;
  unreadable: string;
}

export interface CsvRecord<C extends string> {
  /** The line the record starts on (1 = the header). */
  line: number;
  /** The cells by column, as written (the caller removes the formula guard and checks them). */
  cells: Record<C, string>;
}

/**
 * ok: the file was read; `records` are its rows with the right number of
 * cells, and `issues` the rows without (the caller adds its own and sorts by
 * line). Not ok: the file itself could not be read.
 */
export type CsvRead<C extends string> =
  | { ok: true; records: CsvRecord<C>[]; issues: CsvIssue<C>[]; sha256: string }
  | { ok: false; issues: CsvIssue<C>[] };

/** The report in file order: by line, a row's own issues in the order found (the sort is stable). */
export function byLine<C extends string>(issues: readonly CsvIssue<C>[]): CsvIssue<C>[] {
  return [...issues].sort((a, b) => (a.line ?? 0) - (b.line ?? 0));
}

/** What the person reads for a parser error, by csv-parse's code. */
function parserMessage(error: CsvError, texts: CsvReadTexts): string {
  if (error.code === "CSV_INVALID_CLOSING_QUOTE" || error.code === "CSV_NON_TRIMABLE_CHAR_AFTER_CLOSING_QUOTE") return texts.badQuotes;
  if (error.code === "CSV_QUOTE_NOT_CLOSED") return texts.unclosedQuote;
  return texts.unreadable;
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

/**
 * The file's records, or what keeps it from being read. `bytes` is the whole
 * file, which the caller has already bounded; this checks the bound again so
 * it holds for any caller.
 */
export function readCsv<C extends string>(
  bytes: Uint8Array,
  columns: readonly C[],
  limits: { maxBytes: number; maxRows: number },
  texts: CsvReadTexts,
): CsvRead<C> {
  const file = (message: string): CsvRead<C> => ({ ok: false, issues: [{ line: null, column: "", message }] });
  if (bytes.byteLength > limits.maxBytes) return file(texts.tooLarge);
  if (bytes.byteLength === 0) return file(texts.empty);

  let text: string;
  try {
    // fatal: a byte sequence that is not UTF-8 refuses the file instead of becoming U+FFFD. The decoder drops the BOM.
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return file(texts.notUtf8);
  }
  if (text.trim() === "") return file(texts.empty);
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
      to: limits.maxRows + 2,
      skip_empty_lines: true,
      // Each row's own count is checked below, so every short or long row is reported, not only the first.
      relax_column_count: true,
    }) as unknown as { record: string[]; info: { lines: number } }[];
  } catch (error) {
    if (error instanceof CsvError) {
      const line =
        error.code === "CSV_QUOTE_NOT_CLOSED" ? openQuoteLine(text) : typeof error.lines === "number" && error.lines > 0 ? error.lines : null;
      return { ok: false, issues: [{ line, column: "", message: parserMessage(error, texts) }] };
    }
    throw error;
  }

  const [header, ...data] = records;
  const sameHeader = header !== undefined && header.record.length === columns.length && header.record.every((name, i) => name === columns[i]);
  if (!sameHeader) return { ok: false, issues: [{ line: 1, column: "", message: texts.badHeader }] };
  if (data.length > limits.maxRows) return file(texts.tooManyRows);
  if (data.length === 0) return file(texts.noRows);

  const issues: CsvIssue<C>[] = [];
  const out: CsvRecord<C>[] = [];
  for (const { record, info } of data) {
    const line = startLine(info.lines, record);
    if (record.length !== columns.length) {
      issues.push({ line, column: "", message: texts.columnCount(record.length) });
      continue;
    }
    out.push({ line, cells: Object.fromEntries(columns.map((name, i) => [name, record[i] ?? ""])) as Record<C, string> });
  }
  return { ok: true, records: out, issues, sha256: createHash("sha256").update(bytes).digest("hex") };
}
