"use client";

import { useEffect, useRef, useState, useTransition, type FormEvent } from "react";
import { actFromHome } from "@/app/(protected)/inbox/actions";
import { Button, ButtonLink } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { TextareaField } from "@/components/ui/field";
import { useToast } from "@/components/ui/toast";
import { messages } from "@/lib/i18n/es-MX";
import {
  TAKE_ACTION_ACTIONS,
  TAKE_ACTION_VISIBLE,
  type TakeAction,
  type TakeActionItem,
  type TakeActionName,
} from "@/lib/workflows/take-action";
import { TAKE_ACTION_TITLE_ID, TakeActionFrame } from "./take-action-frame";

// D59 (PR 6b): the card's list and its actions. Approve and reject open a
// Dialog (D43) with an optional comment, the engine's rule; the action
// (actFromHome) revalidates nothing, so the card takes the request out of its
// own list. Then, in this order: the dialog closes, the focus goes to the
// next request (or the previous one, or the card's heading when none is
// left), and the toast (role="status") says what was done. An error of the
// engine stays in the dialog, with its request id, and the request stays.
// Approve and reject are secondary here: the only primary is the dialog's.

const t = messages.takeAction;
const inbox = messages.inbox;

function headingId(requestId: string): string {
  return `tomar-accion-${requestId}`;
}

export function TakeActionList({ items, total, truncated }: TakeAction) {
  const toast = useToast();
  // The ids acted on here, not a copy of the list: when the server sends a new list that already leaves them out (⌘K or another tab), nothing is counted twice.
  const [done, setDone] = useState<ReadonlySet<string>>(() => new Set());
  const [open, setOpen] = useState<{ item: TakeActionItem; action: TakeActionName } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [acting, startTransition] = useTransition();
  const inFlight = useRef(false);
  const wasActing = useRef(false);
  const commentRef = useRef<HTMLTextAreaElement>(null);
  const submitRef = useRef<HTMLButtonElement>(null);
  // What follows a success, once the list has changed and the dialog has closed.
  const settled = useRef<{ focus: string | null; message: string } | null>(null);

  const left = items.filter((item) => !done.has(item.id));
  const shown = left.slice(0, TAKE_ACTION_VISIBLE);
  // Only the ones still in the server's list: a new read has already counted the others out.
  const count = Math.max(total - (items.length - left.length), 0);

  // The Dialog's own effect closes it first (a child's effects run first), so the focus set here stays.
  useEffect(() => {
    const next = settled.current;
    if (!next || open !== null) return;
    settled.current = null;
    const target = (next.focus && document.getElementById(headingId(next.focus))) || document.getElementById(TAKE_ACTION_TITLE_ID);
    target?.focus();
    toast.success(next.message);
  }, [open, done, toast]);

  // The dialog opens on its comment, not on its close button.
  useEffect(() => {
    if (open) commentRef.current?.focus();
  }, [open]);

  // The submit button is disabled while the action runs; on an error the focus comes back to it.
  useEffect(() => {
    if (wasActing.current && !acting && error) submitRef.current?.focus();
    wasActing.current = acting;
  }, [acting, error]);

  function start(item: TakeActionItem, action: TakeActionName) {
    setError(null);
    setOpen({ item, action });
  }

  function close() {
    if (!acting) setOpen(null);
  }

  function confirm(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (!open || inFlight.current) return;
    const { item, action } = open;
    // The engine's rule: an optional comment, trimmed; an empty one is not sent.
    const comment = String(new FormData(e.currentTarget).get("comment") ?? "").trim();
    inFlight.current = true;
    setError(null);
    startTransition(async () => {
      try {
        const result = await actFromHome(action, { requestId: item.id, ...(comment ? { comment } : {}) });
        if (!result.success) {
          setError(result.error);
          return;
        }
        const at = left.findIndex((i) => i.id === item.id);
        const next = left[at + 1] ?? left[at - 1] ?? null;
        settled.current = { focus: next?.id ?? null, message: inbox.done[action] };
        setDone((before) => new Set(before).add(item.id));
        setOpen(null);
      } catch {
        setError(inbox.dialogs.failed);
      } finally {
        inFlight.current = false;
      }
    });
  }

  return (
    <TakeActionFrame
      summary={count > 0 ? <p className="text-sm text-fg-muted">{truncated ? t.countAtLeast(count) : t.count(count)}</p> : null}
    >
      {shown.length > 0 ? (
        <ol className="space-y-3">
          {shown.map((item) => (
            <li key={item.id} className="rounded-lg border border-line p-4">
              <h3 id={headingId(item.id)} tabIndex={-1} className="font-medium text-fg wrap-anywhere">
                {item.title}
              </h3>
              <p className="mt-0.5 text-sm text-fg-muted wrap-anywhere">{inbox.about(item.subjectName)}</p>
              <p className="mt-1 text-xs text-fg-subtle wrap-anywhere">
                {t.requestedBy(item.initiatorName)} · {t.step(item.step)} · {t.received(item.receivedAt)}
              </p>
              <div className="mt-3 flex flex-wrap gap-2">
                {TAKE_ACTION_ACTIONS.map((action) => (
                  <Button key={action} variant="secondary" onClick={() => start(item, action)}>
                    {inbox.actions[action]}
                    <span className="sr-only">{inbox.ofRequest(item.title, item.subjectName)}</span>
                  </Button>
                ))}
                <ButtonLink variant="ghost" href={`/inbox/${item.id}`}>
                  {t.details}
                  <span className="sr-only">{inbox.ofRequest(item.title, item.subjectName)}</span>
                </ButtonLink>
              </div>
            </li>
          ))}
        </ol>
      ) : (
        <p className="text-sm text-fg-subtle">{count > 0 || truncated ? t.moreInInbox : t.empty}</p>
      )}
      {(count > 0 || truncated) && (
        <div className="mt-4">
          <ButtonLink variant="ghost" href="/inbox" aria-label={t.allLabel}>
            {t.all}
          </ButtonLink>
        </div>
      )}
      <Dialog open={open !== null} onClose={close} title={open ? inbox.dialogs[open.action] : ""} busy={acting}>
        {open && (
          <form onSubmit={confirm} className="space-y-5" noValidate>
            <p className="text-sm text-fg-muted wrap-anywhere">
              {open.item.title} · {inbox.about(open.item.subjectName)}
            </p>
            <TextareaField ref={commentRef} label={inbox.dialogs.comment_optional} name="comment" rows={3} maxLength={4000} />
            {error && (
              <p role="alert" className="text-sm text-danger-fg">
                {error}
              </p>
            )}
            <div className="flex flex-wrap gap-3 pt-1">
              <Button ref={submitRef} type="submit" className="flex-1" loading={acting}>
                {inbox.actions[open.action]}
              </Button>
              <Button variant="secondary" onClick={close} disabled={acting}>
                {inbox.dialogs.keep}
              </Button>
            </div>
          </form>
        )}
      </Dialog>
    </TakeActionFrame>
  );
}
