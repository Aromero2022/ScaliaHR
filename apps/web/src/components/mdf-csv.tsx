"use client";

import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import { messages } from "@/lib/i18n/es-MX";
import { Button, buttonClassName } from "@/components/ui/button";
import { InputField } from "@/components/ui/field";
import { fullReload } from "@/lib/navigation/full-reload";
import { mdfCsvColumns } from "@/lib/mdf/csv";
import { mdfObjectName } from "@/lib/mdf/labels";
import type { MdfObjectCode } from "@/lib/mdf/registry";
import { PICKLIST_CSV_MAX_BYTES, issuesToCsv } from "@/lib/picklists/csv";
import { importMdfCsvAction } from "@/app/(protected)/admin-center/manage-data/actions";

// D66 (Phase 11, PR 5b): one object's records in CSV, with 4c's engine. The
// export is a link to the session route (/api/mdf/export); the import, for
// those who may write, a form whose file goes to the Server Action, all or
// nothing. A refused file shows what is wrong, row by row, and offers the
// whole report as a CSV; an accepted one loads the page again in full (D59:
// no router.refresh), and the reload says what changed.

const c = messages.picklistsPage.csv;
const mc = messages.mdf.csv;
/** The rows of the report shown on the page; the downloaded report has all of them. */
const SHOWN = 50;

type Issue = { line: number | null; column: string; message: string };
type Refusal = { error: string; issues: Issue[] };

export function MdfCsv({ object, canEdit }: { object: MdfObjectCode; canEdit: boolean }) {
  const [importing, setImporting] = useState(false);
  const [refusal, setRefusal] = useState<Refusal | null>(null);
  // Each import that comes back gets a new status region: emptied in place, a live region would announce nothing.
  const [finished, setFinished] = useState(0);
  const summaryRef = useRef<HTMLParagraphElement>(null);
  const summaryId = useId();
  const headingId = useId();
  const name = mdfObjectName(object);

  // A refused file: the focus goes to what it says, so it is read at once (WCAG 3.3.1, 4.1.3).
  useEffect(() => {
    if (refusal && !importing) summaryRef.current?.focus();
  }, [refusal, importing]);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (importing) return;
    const form = new FormData(event.currentTarget);
    const file = form.get("file");
    setRefusal(null);
    if (!(file instanceof File) || file.size === 0) {
      setRefusal({ error: c.noFile, issues: [] });
      return;
    }
    // The server refuses it too; here a file over the limit is not sent at all.
    if (file.size > PICKLIST_CSV_MAX_BYTES) {
      setRefusal({ error: c.tooLarge, issues: [] });
      return;
    }
    form.set("object", object);
    setImporting(true);
    try {
      const result = await importMdfCsvAction(form);
      if (!result.success) {
        setRefusal({ error: result.error, issues: result.issues ?? [] });
        setImporting(false);
        setFinished((n) => n + 1);
        return;
      }
      // The list is read again: the page loads in full and then says what changed.
      // The form stays disabled until it does, so the same file cannot be sent twice meanwhile.
      fullReload(mc.imported(result.data.created, result.data.updated, result.data.unchanged));
    } catch {
      // No answer: the import may or may not have been written; the message says to look before sending it again.
      setRefusal({ error: mc.unconfirmed, issues: [] });
      setImporting(false);
      setFinished((n) => n + 1);
    }
  }

  function downloadReport(issues: readonly Issue[]) {
    const url = URL.createObjectURL(new Blob([issuesToCsv(issues)], { type: "text/csv;charset=utf-8" }));
    const link = document.createElement("a");
    link.href = url;
    link.download = mc.reportFileName(object);
    document.body.append(link);
    link.click();
    link.remove();
    // A browser may start the download after click() returns: the URL is released a moment later.
    setTimeout(() => URL.revokeObjectURL(url), 1_000);
  }

  return (
    <section aria-labelledby={headingId} data-glass-card className="space-y-4 rounded-xl border border-line bg-surface p-card">
      <h2 id={headingId} className="text-base font-semibold text-fg">
        {canEdit ? mc.heading : mc.exportHeading}
      </h2>
      <a href={`/api/mdf/export?object=${encodeURIComponent(object)}`} download className={buttonClassName("secondary")}>
        {mc.exportSubmit(name.many)}
      </a>
      {canEdit && (
        <form onSubmit={submit} className="space-y-4" noValidate>
          <InputField
            name="file"
            type="file"
            accept=".csv,text/csv"
            label={mc.fileLabel}
            hint={mc.importHint(mdfCsvColumns(object).join(", "))}
            required
            disabled={importing}
          />
          <Button type="submit" variant="secondary" loading={importing}>
            {importing ? mc.importing : mc.importSubmit}
          </Button>
          {/* The button is disabled while the file is read, so its text is not heard: the import says it here. */}
          <p key={finished} role="status" className="sr-only">
            {importing ? mc.importing : ""}
          </p>
        </form>
      )}
      {refusal && (
        <div className="space-y-3 rounded-lg border border-danger-line bg-danger-subtle px-4 py-3 text-sm text-danger-fg">
          {/* An alert takes its name only from the author: named by its own text, the reader says it when it takes the focus. */}
          <p ref={summaryRef} id={summaryId} tabIndex={-1} role="alert" aria-labelledby={summaryId} className="font-medium">
            {refusal.error}
          </p>
          {refusal.issues.length > 0 && (
            <>
              <ul aria-label={mc.issuesLabel} className="list-disc space-y-1 pl-5">
                {refusal.issues.slice(0, SHOWN).map((issue, i) => (
                  // Our own Spanish texts (the import's checks), never a database or parser message.
                  <li key={i}>{`${c.issueAt(issue.line, issue.column)}: ${issue.message}`}</li>
                ))}
              </ul>
              {refusal.issues.length > SHOWN && <p>{c.issuesShown(SHOWN, refusal.issues.length)}</p>}
              <Button variant="secondary" onClick={() => downloadReport(refusal.issues)}>
                {c.downloadReport}
              </Button>
            </>
          )}
        </div>
      )}
    </section>
  );
}
