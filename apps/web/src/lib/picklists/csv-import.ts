// D65 (Phase 11, PR 4c): reads an import's file into rows, or into the list
// of what is wrong with it, before anything touches the database. The bytes
// are UTF-8 (the BOM accepted and dropped), the parser is csv-parse (RFC 4180,
// strict quotes), the header must be D65's, exactly and in order, and parsing
// stops past 5,000 rows (the engine in lib/csv/read.ts, which D66's objects
// share since PR 5b). Every row is checked with zod, all of them, so the
// report lists every problem of the file at once.
import "server-only";
import { z } from "zod";
import { byLine, readCsv } from "@/lib/csv/read";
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

/**
 * The file's rows, or its issues. `bytes` is the whole file, which the caller
 * has already bounded (PICKLIST_CSV_MAX_BYTES); this checks the bound again so
 * it holds for any caller.
 */
export function parsePicklistCsv(bytes: Uint8Array): PicklistCsvParse {
  const read = readCsv(bytes, PICKLIST_CSV_COLUMNS, { maxBytes: PICKLIST_CSV_MAX_BYTES, maxRows: PICKLIST_CSV_MAX_ROWS }, c);
  if (!read.ok) return { ok: false, issues: read.issues };

  const issues: PicklistCsvIssue[] = [...read.issues];
  const rows: PicklistCsvRow[] = [];
  const firstLine = new Map<string, number>();
  for (const { line, cells: raw } of read.records) {
    const cells = Object.fromEntries(PICKLIST_CSV_COLUMNS.map((name) => [name, unguardFormula(raw[name])]));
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
  if (issues.length > 0) return { ok: false, issues: byLine(issues) };
  return { ok: true, rows, sha256: read.sha256 };
}
