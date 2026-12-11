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
import { useRequestActed } from "./request-acted";

// D59 (PR 6b): the card's groups, their lists and their actions. One group per
// request type (the user's decision of 2026-12-01, as SuccessFactors' «Take
// Action»): a button with aria-expanded and aria-controls opens and closes it
// (all start closed), and an open group shows its five waiting longest and a
// «Ver todas» to the inbox filtered by its type. Approve and reject open a
// Dialog (D43) with an optional comment, the engine's rule; the action
// (actFromHome) revalidates nothing, so the card takes the request out of its
// own list and the group's count goes down. Then, in this order: the dialog
// closes, the focus goes to the next request of the group (or the previous
// one, or the group's button when the rest of it was not read in full);
// when the group is left empty it is gone and the focus goes to the
// next group, or the card's heading when no group follows; and only then the
// toast (role="status") says what was done. An error of the engine stays in
// the dialog, with its request id, and the request stays. Approve and reject
// are secondary here: the only primary is the dialog's.

const t = messages.takeAction;
const inbox = messages.inbox;

/** A request type as an id fragment. The database's CHECK keeps object types to a lowercase letter and then 1 to 62 of [a-z0-9_-], so this changes nothing today; it keeps an id valid whatever comes. */
function idOf(type: string): string {
  return type.replace(/[^A-Za-z0-9_-]/g, "_");
}
const toggleId = (type: string) => `tomar-accion-grupo-${idOf(type)}`;
const panelId = (type: string) => `tomar-accion-lista-${idOf(type)}`;
const headingId = (requestId: string) => `tomar-accion-${requestId}`;

export function TakeActionList({ groups, total, truncated }: TakeAction) {
  const toast = useToast();
  // The ids acted on here, not a copy of the lists: when the server sends new ones that already leave them out (⌘K or another tab), nothing is counted twice.
  const [done, setDone] = useState<ReadonlySet<string>>(() => new Set());
  // D59 (PR 7): kept to the lists. A new payload that no longer has an id forgets it, so a request that waits on the
  // person again later (sent back and resubmitted) shows again.
  const [listed, setListed] = useState(groups);
  if (groups !== listed) {
    setListed(groups);
    const ids = new Set(groups.flatMap((group) => group.items.map((item) => item.id)));
    setDone((before) => ([...before].every((id) => ids.has(id)) ? before : new Set([...before].filter((id) => ids.has(id)))));
  }
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set());
  const [open, setOpen] = useState<{ item: TakeActionItem; type: string; action: TakeActionName } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [acting, startTransition] = useTransition();
  const inFlight = useRef(false);
  const wasActing = useRef(false);
  const commentRef = useRef<HTMLTextAreaElement>(null);
  const submitRef = useRef<HTMLButtonElement>(null);
  // What follows a success, once the lists have changed and the dialog has closed: the id of the element to focus.
  const settled = useRef<{ focus: string | null; message: string } | null>(null);

  // Each group without what was acted on here; a group left with nothing waiting is gone.
  const shownGroups = groups
    .map((group) => {
      const left = group.items.filter((item) => !done.has(item.id));
      return { ...group, left, count: Math.max(group.count - (group.items.length - left.length), 0) };
    })
    .filter((group) => group.count > 0);
  const actedHere = groups.reduce((n, group) => n + group.items.filter((item) => done.has(item.id)).length, 0);
  const count = Math.max(total - actedHere, 0);

  // ⌘K acted on one of this card's requests (D59, PR 7: no action renders the Home again): it leaves the card
  // when it no longer waits on the person's approval, with no toast or focus of its own (the palette's say it).
  // One past the requests read in full is not here: its group's count goes down with the next read.
  // Not read back, it stays while the engine's status is still pending: whether it waits on them is not guessed.
  useRequestActed(({ requestId, status, readBack }) => {
    const stillWaits = readBack.view === "shown" ? readBack.request.role === "approver" : readBack.view === "failed" && status === "pending";
    if (stillWaits || !groups.some((group) => group.items.some((item) => item.id === requestId))) return;
    setDone((before) => new Set(before).add(requestId));
  });

  // The Dialog's own effect closes it first (a child's effects run first), so the focus set here stays.
  useEffect(() => {
    const next = settled.current;
    if (!next || open !== null) return;
    settled.current = null;
    const target = (next.focus && document.getElementById(next.focus)) || document.getElementById(TAKE_ACTION_TITLE_ID);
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

  function toggle(type: string) {
    setExpanded((before) => {
      const next = new Set(before);
      if (!next.delete(type)) next.add(type);
      return next;
    });
  }

  function start(item: TakeActionItem, type: string, action: TakeActionName) {
    setError(null);
    setOpen({ item, type, action });
  }

  function close() {
    if (!acting) setOpen(null);
  }

  /** Where the focus goes once the request leaves: the next request of its group, or the previous one; if the group is left empty, the next group; else (null) the card's heading. */
  function focusAfter(requestId: string, type: string): string | null {
    const at = shownGroups.findIndex((group) => group.type === type);
    const group = shownGroups[at];
    if (!group) return null;
    if (group.count > 1) {
      const index = group.left.findIndex((item) => item.id === requestId);
      const neighbour = group.left[index + 1] ?? group.left[index - 1];
      return neighbour ? headingId(neighbour.id) : toggleId(type);
    }
    const following = shownGroups[at + 1];
    return following ? toggleId(following.type) : null;
  }

  function confirm(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (!open || inFlight.current) return;
    const { item, type, action } = open;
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
        settled.current = {
          focus: focusAfter(item.id, type),
          message: result.data.changeNotApplied ? messages.ecPending.approvedNotApplied : inbox.done[action],
        };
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
      {shownGroups.length > 0 ? (
        <ul className="divide-y divide-line rounded-lg border border-line">
          {shownGroups.map((group) => {
            const isOpen = expanded.has(group.type);
            return (
              <li key={group.type} className="px-4 py-2">
                <h3 className="text-base">
                  <button
                    id={toggleId(group.type)}
                    type="button"
                    aria-expanded={isOpen}
                    aria-controls={panelId(group.type)}
                    onClick={() => toggle(group.type)}
                    className="flex min-h-11 w-full items-center justify-between gap-3 rounded-lg text-left font-medium text-fg"
                  >
                    <span className="wrap-anywhere">
                      {truncated ? t.groupAtLeast(group.label, group.count) : t.group(group.label, group.count)}
                    </span>
                    <svg
                      aria-hidden="true"
                      focusable="false"
                      viewBox="0 0 24 24"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth={2}
                      className={`h-5 w-5 shrink-0 text-fg-muted motion-safe:transition-transform ${isOpen ? "rotate-180" : ""}`}
                    >
                      <path strokeLinecap="round" strokeLinejoin="round" d="m6 9 6 6 6-6" />
                    </svg>
                  </button>
                </h3>
                {group.module && <p className="text-xs text-fg-subtle">{group.module}</p>}
                <div id={panelId(group.type)} hidden={!isOpen} className="pb-2 pt-3">
                  {group.left.length > 0 ? (
                    <ol className="space-y-3">
                      {group.left.slice(0, TAKE_ACTION_VISIBLE).map((item) => (
                        <li key={item.id} className="rounded-lg border border-line p-4">
                          {/* Phase 11, PR 0: the person in the heading (an inline span, so its name reads «…, sobre …»):
                              the headings of a group differ, also the one the focus lands on after an action. */}
                          <h4 id={headingId(item.id)} tabIndex={-1} className="font-medium text-fg wrap-anywhere">
                            {item.title}
                            <span className="font-normal text-fg-muted">{t.itemAbout(item.subjectName)}</span>
                          </h4>
                          <p className="mt-1 text-xs text-fg-subtle wrap-anywhere">
                            {t.requestedBy(item.initiatorName)} · {t.step(item.step)} · {t.received(item.receivedAt)}
                          </p>
                          <div className="mt-3 flex flex-wrap gap-2">
                            {TAKE_ACTION_ACTIONS.map((action) => (
                              <Button
                                key={action}
                                variant="secondary"
                                aria-label={inbox.actionOn(inbox.actions[action], item.title, item.subjectName)}
                                onClick={() => start(item, group.type, action)}
                              >
                                {inbox.actions[action]}
                              </Button>
                            ))}
                            <ButtonLink variant="ghost" href={`/inbox/${item.id}`} aria-label={inbox.actionOn(t.details, item.title, item.subjectName)}>
                              {t.details}
                            </ButtonLink>
                          </div>
                        </li>
                      ))}
                    </ol>
                  ) : (
                    <p className="text-sm text-fg-subtle">{t.groupMore}</p>
                  )}
                  <div className="mt-3">
                    <ButtonLink variant="ghost" href={`/inbox?type=${encodeURIComponent(group.type)}`} aria-label={t.groupAllLabel(group.label)}>
                      {t.all}
                    </ButtonLink>
                  </div>
                </div>
              </li>
            );
          })}
        </ul>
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
