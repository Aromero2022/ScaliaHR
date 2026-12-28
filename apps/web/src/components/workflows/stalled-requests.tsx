"use client";

import { useEffect, useId, useRef, useState, useTransition } from "react";
import PersonSearch from "@/components/person-search";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { TextareaField } from "@/components/ui/field";
import { LoadError } from "@/components/ui/load-error";
import { Table, type Column } from "@/components/ui/table";
import { useToast } from "@/components/ui/toast";
import { messages } from "@/lib/i18n/es-MX";
import type { ConfigResult, StalledList, StalledRequest } from "@/lib/workflows/config";

// D66 (PR 5f): the tenant's stalled requests and, with admin.manage_workflows
// (edit), «Reasignar» on each one: a Dialog (D43) with the person who approves
// now and an optional comment. Like the editor's edits, the action renders
// nothing again; it answers with the stalled requests as they are now and the
// list takes them into its own state. Then the dialog closes, the focus goes
// to the page's heading (the row is gone: the request is no longer stalled)
// and the toast says it is done.

const t = messages.workflowConfig.stalled;

type Reassign = (input: unknown) => Promise<ConfigResult<{ stalled: StalledList | null }>>;

export function StalledRequests({
  initial,
  limit,
  canEdit,
  reassign,
  headingId,
}: {
  initial: StalledList;
  /** At most this many are listed (STALLED_LIMIT): the notice says so when there are more. */
  limit: number;
  canEdit: boolean;
  reassign: Reassign;
  /** The page's heading (tabIndex -1), where the focus goes after a reassignment. */
  headingId: string;
}) {
  const toast = useToast();
  const [rows, setRows] = useState(initial.rows);
  const [truncated, setTruncated] = useState(initial.truncated);
  const [stale, setStale] = useState(false);
  const [target, setTarget] = useState<StalledRequest | null>(null);
  // A new form each time it opens (no error or value carries over).
  const [session, setSession] = useState(0);
  const c = t.columns;

  const columns: Column<StalledRequest>[] = [
    {
      key: "request",
      header: c.request,
      className: "px-card py-row font-medium text-fg",
      cell: (row) => (
        <>
          {row.workflowName}
          <span className="block font-mono text-xs font-normal text-fg-muted">{row.workflowCode}</span>
        </>
      ),
    },
    { key: "subject", header: c.subject, cell: (row) => row.subjectName },
    { key: "step", header: c.step, cell: (row) => t.stepLabel(row.stepNumber) },
    { key: "approvers", header: c.approvers, cell: (row) => row.approvers.join(", ") },
    {
      key: "since",
      header: c.since,
      cell: (row) => <time dateTime={row.waitingSince}>{row.waitingLabel}</time>,
    },
  ];
  if (canEdit) {
    columns.push({
      key: "actions",
      header: c.actions,
      action: true,
      cell: (row) => (
        <Button
          variant="secondary"
          aria-label={t.reassignFor(row.workflowName, row.subjectName)}
          onClick={() => {
            setSession((n) => n + 1);
            setTarget(row);
          }}
        >
          {t.reassign}
        </Button>
      ),
    });
  }

  // Set when a reassignment is done, until the dialog has closed: while the modal is open the page is inert, so
  // the heading takes the focus only then.
  const settled = useRef(false);

  // The Dialog's own effect closes it first (a child's effects run first), so the focus set here stays.
  useEffect(() => {
    if (!settled.current || target !== null) return;
    settled.current = false;
    document.getElementById(headingId)?.focus();
    toast.success(t.done);
  }, [target, headingId, toast]);

  function reassigned(stalled: StalledList | null) {
    if (stalled === null) {
      // The list could not be read again: the request is no longer stalled, so its row goes; the rest may be stale.
      const done = target?.requestId;
      setRows((current) => current.filter((row) => row.requestId !== done));
      setStale(true);
    } else {
      setRows(stalled.rows);
      setTruncated(stalled.truncated);
      setStale(false);
    }
    settled.current = true;
    setTarget(null);
  }

  return (
    <>
      {stale && <LoadError message={t.listStale} />}
      {truncated && <p data-glass-strip className="text-sm text-fg-muted">{t.truncated(limit)}</p>}
      <div data-glass-card className="rounded-xl border border-line bg-surface">
        <Table caption={t.caption} columns={columns} rows={rows} rowKey={(row) => row.requestId} empty={t.empty} />
      </div>
      {canEdit && (
        <ReassignDialog key={session} target={target} onClose={() => setTarget(null)} reassign={reassign} onDone={reassigned} />
      )}
    </>
  );
}

function ReassignDialog({
  target,
  onClose,
  reassign,
  onDone,
}: {
  target: StalledRequest | null;
  onClose: () => void;
  reassign: Reassign;
  onDone: (stalled: StalledList | null) => void;
}) {
  const [error, setError] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();
  const personRef = useRef<HTMLDivElement>(null);
  const errorId = useId();
  const d = t.dialog;
  // Only the missing person is the search's own error; the server's refusals are the dialog's.
  const personInvalid = error === d.personRequired;

  const focusPerson = () => personRef.current?.querySelector<HTMLElement>("[role=combobox], button")?.focus();

  // The Dialog's own effect has opened it (a child's effects run first): the focus starts on the person.
  useEffect(() => {
    if (target) focusPerson();
  }, [target]);

  function handleSubmit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (!target) return;
    setError(null);
    const form = new FormData(e.currentTarget);
    const toUserId = String(form.get("to_user_id") ?? "");
    const comment = String(form.get("comment") ?? "").trim();
    if (!toUserId) {
      setError(d.personRequired);
      focusPerson();
      return;
    }
    const input = { requestId: target.requestId, toUserId, ...(comment ? { comment } : {}) };
    startTransition(async () => {
      let result: Awaited<ReturnType<Reassign>>;
      try {
        result = await reassign(input);
      } catch {
        setError(messages.workflowConfig.failed);
        return;
      }
      if (!result.success) {
        setError(result.error);
        return;
      }
      onDone(result.data.stalled);
    });
  }

  return (
    <Dialog open={target !== null} onClose={onClose} title={d.title} busy={pending}>
      {target && (
        <form onSubmit={handleSubmit} className="space-y-5" noValidate>
          <p className="text-sm text-fg-muted">{d.description(target.workflowName, target.subjectName)}</p>
          <div ref={personRef}>
            {/* The search is named by this visible label (WCAG 2.5.3) and says it is required, so the text is not read twice. */}
            <p aria-hidden="true" className="mb-2 block text-sm font-medium text-fg-muted">
              {d.person}
              <span className="text-danger-fg"> *</span>
            </p>
            <PersonSearch
              name="to_user_id"
              label={d.person}
              required
              invalid={personInvalid}
              describedBy={personInvalid ? errorId : undefined}
            />
          </div>
          <TextareaField label={d.comment} name="comment" rows={3} maxLength={4000} hint={d.commentHint} />
          {error && (
            <p id={errorId} role="alert" className="text-sm text-danger-fg">
              {error}
            </p>
          )}
          <div className="flex flex-wrap gap-3 pt-1">
            <Button type="submit" className="flex-1" loading={pending}>
              {d.submit}
            </Button>
            <Button variant="secondary" onClick={onClose} disabled={pending}>
              {messages.workflowConfig.cancel}
            </Button>
          </div>
        </form>
      )}
    </Dialog>
  );
}
