"use client";

import { useEffect, useRef, useState, useTransition } from "react";
import { enumLabel, messages } from "@/lib/i18n/es-MX";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { TextareaField } from "@/components/ui/field";
import { useToast } from "@/components/ui/toast";
import PersonSearch from "@/components/person-search";
import { useRequestActed } from "@/components/workflows/request-acted";
import { LoadError } from "@/components/ui/load-error";
import type { InboxActionName, RequestView } from "@/lib/workflows/inbox";
import type { PendingChangeView } from "@/lib/ec/pending-change";
import { actOnRequest, type ActedRequest } from "../actions";

const t = messages.inbox;

// D43: each action opens a Dialog (native <dialog>) with its comment; the
// result is a toast. The first action is the page's one primary (approve, or
// resubmit for the initiator); rejecting and cancelling read as danger, the
// rest as secondary.
//
// D59 (PR 7): the action renders nothing again (actOnRequest revalidates no
// path); it answers with the request as it is now, and this page takes it into
// its own state: the status, the actions and the log. Then, in this order, the
// dialog closes, the focus moves (the opener may be gone) and only then the
// toast (role="status") says what was done. ⌘K acting on this same request
// tells this page too (request-acted.ts).
//
// Phase 11, PR 0: where the focus goes. With actions left (a comment), to
// their heading, as before. With none (approved, rejected), to the request's
// title, whose description is its status: the reader says «…, Estado:
// Aprobada» there, and the status stays on the page after the 5 s toast.
const VARIANT: Record<InboxActionName, "primary" | "secondary" | "danger"> = {
  approve: "primary",
  resubmit: "primary",
  send_back: "secondary",
  delegate: "secondary",
  comment: "secondary",
  reject: "danger",
  cancel: "danger",
};

/** The heading of the actions' section, where the focus goes after an action that leaves some. */
const SECTION_HEADING = "request-actions";
/** The request's title, where the focus goes after an action that leaves none; its description is the status. */
const TITLE = "request-title";
const STATUS = "request-status";

/**
 * The view after an action: the request read back; hidden by RLS or not read,
 * the engine's status and no actions left (what the person may do now is not
 * known). Not read, the page also says so, with the request id.
 */
function applied(view: RequestView, { status, readBack }: ActedRequest): { view: RequestView; stale: string | null } {
  if (readBack.view === "shown") return { view: readBack.request, stale: null };
  return { view: { ...view, status, actions: [] }, stale: readBack.view === "failed" ? readBack.viewError : null };
}

export default function RequestActions({ initial }: { initial: RequestView }) {
  const toast = useToast();
  const d = t.detail;
  const [view, setView] = useState(initial);
  // A new payload from the server (the same URL opened again) replaces what this page kept.
  const [base, setBase] = useState(initial);
  const [stale, setStale] = useState<string | null>(null);
  if (initial !== base) {
    setBase(initial);
    setView(initial);
    setStale(null);
  }
  const [current, setCurrent] = useState<InboxActionName | null>(null);
  // What the action that just succeeded says: once the dialog is gone, the focus moves and then the toast.
  const settled = useRef<string | null>(null);

  useEffect(() => {
    if (current !== null || settled.current === null) return;
    const message = settled.current;
    settled.current = null;
    document.getElementById(view.actions.length > 0 ? SECTION_HEADING : TITLE)?.focus();
    toast.success(message);
  }, [current, view, toast]);

  function succeeded(action: InboxActionName, acted: ActedRequest) {
    settled.current = acted.changeNotApplied ? messages.ecPending.approvedNotApplied : t.done[action];
    const next = applied(view, acted);
    setView(next.view);
    setStale(next.stale);
    // Its own dialog closes; another one, opened after Esc while this ran, stays (the toast waits for it).
    setCurrent((open) => (open === action ? null : open));
  }

  useRequestActed((acted) => {
    if (acted.requestId !== view.id) return;
    const next = applied(view, acted);
    setView(next.view);
    setStale(next.stale);
    // A dialog of this page for an action ⌘K's left no longer allowed closes, with no toast of its own.
    setCurrent((open) => (open && !next.view.actions.includes(open) ? null : open));
  });

  return (
    <>
      <div data-glass-card className="rounded-xl border border-line bg-surface p-card">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0">
            {/* tabIndex -1: after an action that leaves none, the focus lands here. */}
            <h1 id={TITLE} tabIndex={-1} aria-describedby={STATUS} className="text-2xl font-bold text-fg focus:outline-none">
              {view.title}
            </h1>
            <p className="mt-1 text-sm text-fg-muted">{t.about(view.subjectName)}</p>
          </div>
          <p id={STATUS}>
            <span className="sr-only">{d.status}: </span>
            <Badge enumName="workflow_request_status" value={view.status} />
          </p>
        </div>
        <dl className="mt-6 grid grid-cols-1 gap-4 text-sm sm:grid-cols-2">
          <div>
            <dt className="text-fg-subtle">{d.subject}</dt>
            <dd className="mt-1 text-fg">{view.subjectName}</dd>
          </div>
          <div>
            <dt className="text-fg-subtle">{d.initiator}</dt>
            <dd className="mt-1 text-fg">{view.initiatorName}</dd>
          </div>
          <div>
            <dt className="text-fg-subtle">{d.started}</dt>
            <dd className="mt-1 text-fg">{view.startedLabel}</dd>
          </div>
        </dl>
      </div>

      {view.change && <ProposedChange change={view.change} />}

      <section aria-labelledby={SECTION_HEADING} data-glass-card className="rounded-xl border border-line bg-surface p-card">
        {/* tabIndex -1: after an action that leaves some, the dialog's opener may be gone; the focus lands here. */}
        <h2 id={SECTION_HEADING} tabIndex={-1} className="text-lg font-semibold text-fg focus:outline-none">
          {d.actionsHeading}
        </h2>
        {stale && (
          <p role="alert" className="mt-2 text-sm text-danger-fg">
            {stale}
          </p>
        )}
        {view.actions.length > 0 ? (
          <div className="mt-4 flex flex-wrap gap-3">
            {view.actions.map((action) => (
              <Button key={action} variant={VARIANT[action]} onClick={() => setCurrent(action)}>
                {t.actions[action]}
              </Button>
            ))}
          </div>
        ) : (
          <p className="mt-2 text-sm text-fg-muted">{d.noActions}</p>
        )}
        {/* A new dialog per action: no error or pending state carries over from the last one. */}
        <ActionDialog
          key={current ?? "none"}
          requestId={view.id}
          action={current}
          onClose={() => setCurrent(null)}
          onSucceeded={succeeded}
        />
      </section>

      <section aria-labelledby="request-log" data-glass-card className="rounded-xl border border-line bg-surface p-card">
        <h2 id="request-log" className="text-lg font-semibold text-fg">
          {d.log}
        </h2>
        {view.ccOnly ? (
          <p className="mt-2 text-sm text-fg-muted">{d.ccNote}</p>
        ) : view.log.length === 0 ? (
          <p className="mt-2 text-sm text-fg-muted">{d.logEmpty}</p>
        ) : (
          // role="list": Safari drops the list semantics of a list without markers.
          <ol role="list" className="mt-4 space-y-4">
            {view.log.map((entry) => (
              <li key={entry.id} className="border-l-2 border-line pl-4">
                <p className="text-sm text-fg">
                  <span className="font-medium">{entry.actorName}</span>
                  {" · "}
                  {enumLabel("workflow_action_type", entry.action)}
                  {entry.delegateName
                    ? ` · ${entry.action === "reassign" ? d.reassignedTo(entry.delegateName) : d.delegatedTo(entry.delegateName)}`
                    : null}
                </p>
                <p className="text-xs text-fg-subtle">
                  <time dateTime={entry.createdAt}>{entry.createdLabel}</time>
                </p>
                {entry.comment ? (
                  <p className="mt-1 whitespace-pre-line break-words text-sm text-fg-muted">
                    <span className="sr-only">{d.commentLabel} </span>
                    {entry.comment}
                  </p>
                ) : null}
              </li>
            ))}
          </ol>
        )}
      </section>
    </>
  );
}

function ActionDialog({
  requestId,
  action,
  onClose,
  onSucceeded,
}: {
  requestId: string;
  action: InboxActionName | null;
  onClose: () => void;
  onSucceeded: (action: InboxActionName, acted: ActedRequest) => void;
}) {
  const [error, setError] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();
  const commentRef = useRef<HTMLTextAreaElement>(null);
  const personRef = useRef<HTMLDivElement>(null);
  const d = t.dialogs;

  const focusPerson = () => personRef.current?.querySelector<HTMLElement>("[role=combobox], button")?.focus();

  // The Dialog's own effect has opened it (a child's effects run first): the
  // focus starts on the field the action needs, not on the close button.
  useEffect(() => {
    if (action === "delegate") focusPerson();
    else if (action) commentRef.current?.focus();
  }, [action]);

  function handleSubmit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (!action) return;
    const form = new FormData(e.currentTarget);
    const comment = String(form.get("comment") ?? "").trim();
    const toUserId = String(form.get("to_user_id") ?? "");
    if (action === "delegate" && !toUserId) {
      setError(d.delegate_required);
      focusPerson();
      return;
    }
    if (action === "comment" && !comment) {
      setError(messages.workflowErrors.commentRequired);
      commentRef.current?.focus();
      return;
    }
    const input = {
      requestId,
      ...(comment ? { comment } : {}),
      ...(action === "delegate" ? { toUserId } : {}),
    };
    startTransition(async () => {
      let result: Awaited<ReturnType<typeof actOnRequest>>;
      try {
        result = await actOnRequest(action, input);
      } catch {
        setError(d.failed);
        return;
      }
      if (!result.success) {
        setError(result.error);
        return;
      }
      onSucceeded(action, result.data);
    });
  }

  // Esc closes the native dialog even while the action runs; its result then
  // still reaches the page and the toast (or, for an error, the next try).
  return (
    <Dialog open={action !== null} onClose={onClose} title={action ? d[action] : ""}>
      {action && (
        <form onSubmit={handleSubmit} className="space-y-5" noValidate>
          {action === "delegate" && (
            <div ref={personRef}>
              <p className="mb-2 block text-sm font-medium text-fg-muted">
                {d.delegate_to}
                <span aria-hidden="true" className="text-danger-fg"> *</span>
              </p>
              <PersonSearch name="to_user_id" label={d.delegate_search} />
            </div>
          )}
          <TextareaField
            ref={commentRef}
            label={action === "comment" ? d.comment_label : d.comment_optional}
            name="comment"
            rows={3}
            maxLength={4000}
            required={action === "comment"}
          />
          {error && (
            <p role="alert" className="text-sm text-danger-fg">
              {error}
            </p>
          )}
          <div className="flex flex-wrap gap-3 pt-1">
            <Button type="submit" className="flex-1" loading={pending}>
              {t.actions[action]}
            </Button>
            <Button variant="secondary" onClick={onClose} disabled={pending}>
              {d.keep}
            </Button>
          </div>
        </form>
      )}
    </Dialog>
  );
}

/**
 * D66 (PR 5h): the EC change the request carries, for its participants: the fields it sets with
 * their values, its effective date, and what became of it (it is written only on the final
 * approval; a change that was not applied says why). An action's read-back brings it up to date.
 */
function ProposedChange({ change }: { change: PendingChangeView }) {
  const p = messages.ecPending;
  return (
    <section aria-labelledby="request-change" data-glass-card className="rounded-xl border border-line bg-surface p-card">
      <h2 id="request-change" className="text-lg font-semibold text-fg">
        {p.proposedTitle}
      </h2>
      <p className={`mt-2 text-sm ${change.status === "not_applied" ? "text-danger-fg" : "text-fg-muted"}`}>{change.outcome}</p>
      {change.labelsError && <LoadError message={change.labelsError} />}
      <dl className="mt-4 grid grid-cols-1 gap-4 text-sm sm:grid-cols-2">
        <div>
          <dt className="text-fg-subtle">{p.effectiveDate}</dt>
          <dd className="mt-1 text-fg">{change.effectiveDate}</dd>
        </div>
        {change.rows.map((row) => (
          <div key={row.column}>
            <dt className="text-fg-subtle">{row.field}</dt>
            <dd className="mt-1 wrap-anywhere text-fg">{row.value}</dd>
          </div>
        ))}
      </dl>
    </section>
  );
}
