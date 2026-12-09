"use client";

import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import { messages } from "@/lib/i18n/es-MX";
import { Button, buttonClassName } from "@/components/ui/button";
import { InputField } from "@/components/ui/field";
import { fullReload } from "@/lib/navigation/full-reload";
import { issuesToCsv, type PicklistCsvIssue } from "@/lib/picklists/csv";
import { importPicklistsCsvAction } from "@/app/(protected)/admin-center/picklists/actions";

// D65 (Phase 11, PR 4c): import and export in CSV, on the Picklist Center's
// list (all picklists) and on a picklist's page (that one). The export is a
// link to the session route (/api/picklists/export); the import, for those
// who may edit, a form whose file goes to the Server Action. A refused file
// shows what is wrong, row by row, and offers the whole report as a CSV; an
// accepted one loads the page again in full (D59: no router.refresh), and
// the reload says what changed (fullReload's notice). The import button is a
// secondary one: the page's primary is «Crear picklist» (D43).

const c = messages.picklistsPage.csv;
/** The rows of the report shown on the page; the downloaded report has all of them. */
const SHOWN = 50;

interface Props {
  /** admin.manage_picklists (edit): without it, only the export. */
  canEdit: boolean;
  /** The picklist of the page, or undefined on the list (all of them). */
  picklist?: { code: string; name: string };
}

type Refusal = { error: string; issues: PicklistCsvIssue[] };

export function PicklistCsv({ canEdit, picklist }: Props) {
  const [importing, setImporting] = useState(false);
  const [refusal, setRefusal] = useState<Refusal | null>(null);
  const summaryRef = useRef<HTMLParagraphElement>(null);
  const summaryId = useId();

  // A refused file: the focus goes to what it says, so it is read at once (WCAG 3.3.1, 4.1.3).
  useEffect(() => {
    if (refusal && !importing) summaryRef.current?.focus();
  }, [refusal, importing]);

  const exportHref = picklist ? `/api/picklists/export?picklist=${encodeURIComponent(picklist.code)}` : "/api/picklists/export";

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
    setImporting(true);
    try {
      const result = await importPicklistsCsvAction(form);
      if (!result.success) {
        setRefusal({ error: result.error, issues: result.issues ?? [] });
        return;
      }
      // The counts and values on the page are read again: the page loads in full and then says what changed.
      fullReload(c.imported(result.data.created, result.data.updated, result.data.unchanged));
    } catch {
      setRefusal({ error: c.saveFailed, issues: [] });
    } finally {
      setImporting(false);
    }
  }

  function downloadReport(issues: readonly PicklistCsvIssue[]) {
    const url = URL.createObjectURL(new Blob([issuesToCsv(issues)], { type: "text/csv;charset=utf-8" }));
    const link = document.createElement("a");
    link.href = url;
    link.download = c.reportFileName;
    document.body.append(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(url);
  }

  return (
    <section aria-labelledby="picklist-csv-heading" className="space-y-4 rounded-xl border border-line bg-surface p-6">
      <h2 id="picklist-csv-heading" className="text-base font-semibold text-fg">
        {c.heading}
      </h2>
      <a href={exportHref} download className={buttonClassName("secondary")}>
        {picklist ? c.exportOne(picklist.name) : c.exportAll}
      </a>
      {canEdit && (
        <form onSubmit={submit} className="space-y-4" noValidate>
          <InputField name="file" type="file" accept=".csv,text/csv" label={c.fileLabel} hint={c.importHint} required disabled={importing} />
          <Button type="submit" variant="secondary" loading={importing}>
            {importing ? c.importing : c.importSubmit}
          </Button>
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
              <ul aria-label={c.issuesLabel} className="list-disc space-y-1 pl-5">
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
