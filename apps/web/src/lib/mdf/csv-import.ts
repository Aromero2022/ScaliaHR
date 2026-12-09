// D66 (Phase 11, PR 5b): reads a foundation object's CSV into rows, or into
// the list of what is wrong with it, before anything touches the database.
// The engine is D65's (lib/csv/read.ts: UTF-8, RFC 4180, 1 MB, 5,000 rows,
// the exact header); every row is checked with the same zod as the forms', so
// the report lists every problem of the file at once.
import "server-only";
import { z } from "zod";
import { byLine, readCsv, type CsvIssue } from "@/lib/csv/read";
import { messages } from "@/lib/i18n/es-MX";
import { PICKLIST_CSV_MAX_BYTES, PICKLIST_CSV_MAX_ROWS, unguardFormula } from "@/lib/picklists/csv";
import type { MdfCsvRow } from "./admin";
import { mdfCsvColumns } from "./csv";
import { MDF_STATUSES, mdfFields, type MdfObjectCode } from "./registry";
import { dateSchema, fieldSchema, labelSchema, optionalLabel, storedCode } from "./schema";

const c = messages.mdf.csv;
const engine = messages.picklistsPage.csv;

export type MdfCsvParse = { ok: true; rows: MdfCsvRow[]; sha256: string } | { ok: false; issues: CsvIssue[] };

const emptyAsNull = (v: unknown) => (v === "" ? null : v);

function rowSchema(object: MdfObjectCode) {
  return z
    .object({
      code: storedCode,
      "label_es-MX": labelSchema,
      "label_en-US": optionalLabel,
      status: z.enum(MDF_STATUSES, { message: c.invalidStatus }),
      effective_start: dateSchema,
      effective_end: z.preprocess(emptyAsNull, dateSchema.nullable()),
      ...Object.fromEntries(mdfFields(object).map((f) => [f.code, fieldSchema(f)])),
    })
    .strict()
    .refine((r) => r.effective_end === null || r.effective_end >= r.effective_start, {
      message: messages.mdf.errors.invalidWindow,
      path: ["effective_end"],
    });
}

/** The file's rows, or its issues. `bytes` is the whole file, already bounded by the caller (and again here). */
export function parseMdfCsv(object: MdfObjectCode, bytes: Uint8Array): MdfCsvParse {
  const columns = mdfCsvColumns(object);
  const read = readCsv(bytes, columns, { maxBytes: PICKLIST_CSV_MAX_BYTES, maxRows: PICKLIST_CSV_MAX_ROWS }, {
    tooLarge: engine.tooLarge,
    empty: engine.empty,
    notUtf8: engine.notUtf8,
    noRows: engine.noRows,
    badHeader: c.badHeader(columns.join(", ")),
    tooManyRows: engine.tooManyRows,
    columnCount: (n) => c.columnCount(n, columns.length),
    badQuotes: engine.badQuotes,
    unclosedQuote: engine.unclosedQuote,
    unreadable: engine.unreadable,
  });
  if (!read.ok) return { ok: false, issues: read.issues };

  const schema = rowSchema(object);
  const fields = mdfFields(object);
  const issues: CsvIssue[] = [...read.issues];
  const rows: MdfCsvRow[] = [];
  const firstLine = new Map<string, number>();
  for (const { line, cells: raw } of read.records) {
    const cells = Object.fromEntries(columns.map((name) => [name, unguardFormula(raw[name] ?? "")]));
    const parsed = schema.safeParse(cells);
    if (!parsed.success) {
      for (const issue of parsed.error.issues) {
        const column = columns.find((name) => name === issue.path[0]) ?? "";
        const text = issue.code === "invalid_type" ? messages.mdf.errors.invalidInput : issue.message;
        issues.push({ line, column, message: text });
      }
      continue;
    }
    const r = parsed.data as Record<string, string | null | undefined>;
    const code = r.code as string;
    const seen = firstLine.get(code);
    if (seen !== undefined) {
      issues.push({ line, column: "code", message: c.duplicateInFile(seen) });
      continue;
    }
    firstLine.set(code, line);
    const es = r["label_es-MX"] as string;
    const en = r["label_en-US"] ?? undefined;
    rows.push({
      line,
      code,
      labels: en === undefined ? { "es-MX": es } : { "es-MX": es, "en-US": en },
      status: r.status as MdfCsvRow["status"],
      effectiveStart: r.effective_start as string,
      effectiveEnd: r.effective_end ?? null,
      fields: Object.fromEntries(fields.map((f) => [f.code, r[f.code] ?? null])),
    });
  }
  if (issues.length > 0) return { ok: false, issues: byLine(issues) };
  return { ok: true, rows, sha256: read.sha256 };
}
