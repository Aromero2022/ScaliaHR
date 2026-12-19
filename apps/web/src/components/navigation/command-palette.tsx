"use client";

import { useRouter } from "next/navigation";
import { useEffect, useId, useLayoutEffect, useRef, useState, useTransition } from "react";
import { clsx } from "clsx";
import { Dialog } from "@/components/ui/dialog";
import { Badge } from "@/components/ui/badge";
import { Button, ButtonLink } from "@/components/ui/button";
import { TextareaField } from "@/components/ui/field";
import { useToast } from "@/components/ui/toast";
import { messages } from "@/lib/i18n/es-MX";
import { usePeopleSearch, useSettledAnnouncement } from "@/components/person-search";
import {
  hasDetailOnlyActions,
  matchPending,
  normalize,
  paletteActions,
  type PaletteAction,
  type PendingItem,
} from "@/lib/navigation/palette-pending";
import { matchTools } from "@/lib/admin-center/search";
import type { AdminToolView } from "@/lib/admin-center/tools";
import { actOnRequest, listMyPending } from "@/app/(protected)/inbox/actions";
import { announceRequestActed } from "@/components/workflows/request-acted";
import { fullNavigate } from "@/lib/navigation/full-reload";
import type { ShellNavItem } from "./app-navigation";

// 9c PR 6b: ⌘K (Ctrl+K) and the header's "Buscar" open a Dialog (D43) with an
// ARIA 1.2 combobox over the destinations of the menu (the same list, already
// filtered by module and RBP) and, with 2 letters or more, people of the
// tenant (/api/colleagues, rate limited). A person opens the employee
// directory on that person, whose row opens the profile only if the person is
// in the reader's population (D47); the URL carries the person's id, never an
// email (9c PR 6c).
//
// D59 (Phase 10, PR 5): a group «Mis pendientes» between «Ir a» and
// «Personas», read once per opening and again after an engine error
// (listMyPending: the inbox's reads, so RLS decides) and matched here. A
// request opens its own view inside the same Dialog, with the actions the
// palette runs (approve, send back, reject, comment); each one asks to
// confirm and goes through actOnRequest, the inbox's Server Action, so the
// engine decides again whether the step is the person's. Delegating,
// resubmitting and cancelling stay on the request's page. Esc steps back one
// view; in the search it first empties a non-empty search, then closes the
// palette. While an action runs the Dialog is busy: it cannot be closed, so
// the action's error always reaches its view. "Tomar Acción para…" on a person
// is still open (ROADMAP, Phase 10).

const t = messages.commandPalette;
const inbox = messages.inbox;

/** D62: what the palette receives of each Admin Center tool. */
export type PaletteTool = Pick<AdminToolView, "id" | "name" | "synonyms" | "section" | "href">;

type Option = { id: string; label: string; detail?: string } & ({ href: string } | { request: PendingItem });

type PendingRead =
  | { status: "loading" }
  | { status: "done"; items: PendingItem[]; truncated: boolean }
  | { status: "error"; message: string };

type View = { kind: "list" } | { kind: "request"; item: PendingItem } | { kind: "confirm"; item: PendingItem; action: PaletteAction };

/** Where the focus goes once a view has rendered. */
type FocusTarget = "input" | "heading" | "comment" | { action: PaletteAction };

/** The comment a palette action carries; the engine's own schema validates it again. */
type ActInput = { requestId: string; comment?: string };

/** Runs an action and reports its error to the view that asked; success closes the palette (CommandPalette). */
type Act = (action: PaletteAction, input: ActInput, onError: (message: string) => void) => void;

// As on the request's page: approving is the view's one primary; rejecting reads as danger.
const VARIANT: Record<PaletteAction, "primary" | "secondary" | "danger"> = {
  approve: "primary",
  send_back: "secondary",
  reject: "danger",
  comment: "secondary",
};

export function CommandPalette({ items, tools = [], people }: { items: ShellNavItem[]; tools?: readonly PaletteTool[]; people: boolean }) {
  const [open, setOpen] = useState(false);
  const [shortcut, setShortcut] = useState<string>(t.shortcut);
  const toast = useToast();
  // The action runs here, where the Dialog's `busy` is decided; its body reports an error.
  const [acting, startAction] = useTransition();
  const inFlight = useRef(false);
  // What the action that succeeded says, kept until the dialog closes and then its toast says it.
  const [succeeded, setSucceeded] = useState<string | null>(null);
  const [announce, setAnnounce] = useState<string | null>(null);

  useEffect(() => {
    if (/Mac|iPhone|iPad/.test(navigator.platform)) setShortcut("⌘ K");
    function onKeyDown(e: KeyboardEvent) {
      if ((e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setOpen(true);
      }
    }
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, []);

  // Closed once the action is over. It renders no page again (D59, PR 7): the
  // page under the palette has already taken the request's new state from the
  // action's answer (announceRequestActed), in the same render as this.
  useEffect(() => {
    if (!succeeded || acting) return;
    setSucceeded(null);
    setOpen(false);
    setAnnounce(succeeded);
  }, [succeeded, acting]);

  // Once the dialog has closed (the page is no longer inert), the toast says
  // it. The native dialog has given the focus back to what had it before ⌘K;
  // if the page's new state removed that element, the focus goes to the content.
  useEffect(() => {
    if (!announce || open) return;
    setAnnounce(null);
    toast.success(announce);
    const focused = document.activeElement;
    if (!focused || focused === document.body || !focused.isConnected) document.getElementById("contenido")?.focus();
  }, [announce, open, toast]);

  const act: Act = (action, input, onError) => {
    // One action at a time, whatever the button's state says.
    if (inFlight.current) return;
    inFlight.current = true;
    startAction(async () => {
      try {
        const result = await actOnRequest(action, input);
        if (result.success) {
          // The page under the palette may show this request (its page, the inbox's list, the Home's card).
          announceRequestActed({ requestId: input.requestId, action, status: result.data.status, readBack: result.data.readBack });
          setSucceeded(result.data.changeNotApplied ? messages.ecPending.approvedNotApplied : inbox.done[action]);
        } else onError(result.error);
      } catch {
        // The call itself failed (no answer from the server): the view says so and reads the list again.
        onError(inbox.dialogs.failed);
      } finally {
        inFlight.current = false;
      }
    });
  };

  return (
    <>
      <button
        type="button"
        onClick={() => setOpen(true)}
        aria-keyshortcuts="Control+K Meta+K"
        className="flex min-h-11 min-w-11 items-center justify-center gap-2 rounded-lg border border-header-control px-3 text-sm text-on-header transition hover:bg-header-hover"
      >
        <svg aria-hidden="true" focusable="false" className="h-5 w-5 shrink-0" fill="none" viewBox="0 0 24 24" strokeWidth={1.5} stroke="currentColor">
          <path strokeLinecap="round" strokeLinejoin="round" d="m21 21-5.197-5.197m0 0A7.5 7.5 0 1 0 5.196 5.196a7.5 7.5 0 0 0 10.607 10.607Z" />
        </svg>
        <span className="sr-only sm:not-sr-only">{t.open}</span>
        <kbd aria-hidden="true" className="hidden rounded-md border border-header-control px-1.5 font-sans text-xs text-on-header lg:inline">
          {shortcut}
        </kbd>
      </button>
      <Dialog open={open} onClose={() => setOpen(false)} title={t.title} busy={acting}>
        <PaletteBody items={items} tools={tools} people={people} onGo={() => setOpen(false)} act={act} acting={acting} />
      </Dialog>
    </>
  );
}

function PaletteBody({
  items,
  tools,
  people,
  onGo,
  act,
  acting,
}: {
  items: ShellNavItem[];
  tools: readonly PaletteTool[];
  people: boolean;
  onGo: () => void;
  act: Act;
  acting: boolean;
}) {
  const router = useRouter();
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  const [view, setView] = useState<View>({ kind: "list" });
  const [pending, setPending] = useState<PendingRead>({ status: "loading" });
  // Each change reads the list again: on opening (the body mounts each time) and after an engine error.
  const [reads, setReads] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const search = usePeopleSearch(people ? query : "", true);
  const listId = useId();
  const headingId = useId();
  const inputRef = useRef<HTMLInputElement>(null);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const commentRef = useRef<HTMLTextAreaElement>(null);
  const submitRef = useRef<HTMLButtonElement>(null);
  const actionRefs = useRef(new Map<PaletteAction, HTMLButtonElement>());
  const focusNext = useRef<FocusTarget | null>(null);
  const wasActing = useRef(false);

  useEffect(() => {
    let stale = false;
    listMyPending().then(
      (result) => {
        if (stale) return;
        setPending(
          result.success ? { status: "done", items: result.data.items, truncated: result.data.truncated } : { status: "error", message: result.error },
        );
      },
      () => {
        if (!stale) setPending({ status: "error", message: inbox.loadError });
      },
    );
    return () => {
      stale = true;
    };
  }, [reads]);

  const q = normalize(query.trim());
  const destinations: Option[] = items
    .filter((item) => !q || normalize(item.label).includes(q))
    .map((item) => ({ id: `nav-${item.href}`, label: item.label, href: item.href }));
  // D62: the Admin Center's tools the person may use (the layout's usableAdminTools), by name and synonyms,
  // like SuccessFactors' Action Search; listed once something is typed.
  const showTools = tools.length > 0 && q.length > 0;
  const toolOptions: Option[] = showTools
    ? matchTools(tools, query).map((tool) => ({
        id: `tool-${tool.id}`,
        label: tool.name,
        detail: messages.adminCenter.sections[tool.section],
        href: tool.href,
      }))
    : [];
  const requests: Option[] =
    pending.status === "done"
      ? matchPending(pending.items, query).map((item) => ({
          id: `request-${item.id}`,
          label: item.title,
          detail: t.pendingDetail(item.subjectName, inbox.roles[item.role]),
          request: item,
        }))
      : [];
  const persons: Option[] =
    search.status === "done"
      ? search.results.map((p) => ({
          id: `person-${p.id}`,
          label: `${p.first_name} ${p.last_name}`,
          detail: p.email,
          // 9c PR 6c: by id, so no email lands in the URL, the history or an access log.
          href: `/employees?person=${p.id}`,
        }))
      : [];
  const options = [...destinations, ...toolOptions, ...requests, ...persons];
  const optionId = (option: Option) => `${listId}-${option.id}`;
  const current = options[Math.min(active, options.length - 1)];

  const showPeople = people && query.trim().length >= 2;
  const peopleNote =
    search.status === "error" ? search.notice : search.status === "done" && persons.length === 0 ? messages.peopleSearch.none : "";
  const pendingNote =
    pending.status === "loading"
      ? t.pendingLoading
      : pending.status === "error"
        ? pending.message
        : requests.length > 0
          ? ""
          : query.trim()
            ? t.pendingNoMatch
            : inbox.none;
  // A failed read of either group is said aloud, never left as "nothing found".
  const announcement = useSettledAnnouncement(
    view.kind === "list"
      ? [
          query.trim() ? t.found(options.length) : "",
          search.status === "error" ? search.notice : "",
          pending.status === "error" ? pending.message : "",
        ]
          .filter(Boolean)
          .join(". ")
      : "",
  );

  // A new search starts at its first option; a new read of the list (after an engine error) keeps the one the person was on.
  useEffect(() => {
    setActive(0);
  }, [query, search]);
  const currentId = view.kind === "list" && current ? optionId(current) : null;
  useEffect(() => {
    if (currentId) document.getElementById(currentId)?.scrollIntoView({ block: "nearest" });
  }, [currentId]);

  // The focus moves with the view, once it has rendered.
  useLayoutEffect(() => {
    const target = focusNext.current;
    if (!target) return;
    focusNext.current = null;
    if (target === "input") inputRef.current?.focus();
    else if (target === "heading") headingRef.current?.focus();
    else if (target === "comment") commentRef.current?.focus();
    else (actionRefs.current.get(target.action) ?? headingRef.current)?.focus();
  }, [view]);

  // A new read can take away the button that had the focus (the step is no longer theirs): the focus goes to the view's heading.
  useEffect(() => {
    if (view.kind === "request" && (document.activeElement === document.body || !document.activeElement?.isConnected)) headingRef.current?.focus();
  }, [view, pending]);

  // The submit button is disabled while the action runs; on an error the focus comes back to it.
  useEffect(() => {
    if (wasActing.current && !acting && error) submitRef.current?.focus();
    wasActing.current = acting;
  }, [acting, error]);

  function show(next: View, focus: FocusTarget) {
    focusNext.current = focus;
    setError(null);
    setView(next);
  }

  function go(option: Option) {
    if ("request" in option) {
      show({ kind: "request", item: option.request }, "heading");
      return;
    }
    onGo();
    // D59 (PR 7): to the page that is already open with another query (a person over /employees), a full load: Next
    // 15.5's router sometimes never commits that navigation (3 of 10 from /employees before this change).
    if (new URL(option.href, window.location.href).pathname === window.location.pathname) fullNavigate(option.href);
    else router.push(option.href);
  }

  function backToList(item: PendingItem) {
    const index = options.findIndex((option) => "request" in option && option.request.id === item.id);
    setActive(index >= 0 ? index : 0);
    show({ kind: "list" }, "input");
  }

  function onKeyDown(e: React.KeyboardEvent<HTMLInputElement>) {
    // Esc empties a non-empty search first, in every browser; on an empty one the native dialog closes.
    if (e.key === "Escape" && query) {
      e.preventDefault();
      setQuery("");
      return;
    }
    if (options.length === 0) return;
    if (e.key === "ArrowDown") setActive((i) => (i + 1) % options.length);
    else if (e.key === "ArrowUp") setActive((i) => (i <= 0 ? options.length - 1 : i - 1));
    else if (e.key === "Enter" && current) go(current);
    else return;
    e.preventDefault();
  }

  // Esc steps back one view instead of closing the palette (the native dialog
  // closes on a keydown nobody prevented); while an action runs, it waits.
  function onViewKeyDown(e: React.KeyboardEvent<HTMLDivElement>) {
    if (e.key !== "Escape" || view.kind === "list") return;
    e.preventDefault();
    if (acting) return;
    if (view.kind === "request") backToList(view.item);
    else show({ kind: "request", item: view.item }, { action: view.action });
  }

  function confirm(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (view.kind !== "confirm" || acting) return;
    const comment = String(new FormData(e.currentTarget).get("comment") ?? "").trim();
    if (view.action === "comment" && !comment) {
      setError(messages.workflowErrors.commentRequired);
      commentRef.current?.focus();
      return;
    }
    setError(null);
    act(view.action, { requestId: view.item.id, ...(comment ? { comment } : {}) }, (message) => {
      setError(message);
      // The step may have changed meanwhile: the list is read again, and going back shows what holds now.
      setReads((n) => n + 1);
    });
  }

  /** The request as the last read has it; one that left the list keeps its title and offers nothing. */
  function latest(item: PendingItem): PendingItem {
    if (pending.status !== "done") return item;
    return pending.items.find((candidate) => candidate.id === item.id) ?? { ...item, actions: [] };
  }

  const renderOption = (option: Option) => (
    <li
      key={option.id}
      id={optionId(option)}
      role="option"
      aria-selected={option === current}
      onMouseDown={(e) => e.preventDefault()}
      onClick={() => go(option)}
      className={clsx(
        "flex min-h-11 cursor-pointer flex-col justify-center rounded-lg px-3 text-sm text-fg",
        option === current ? "bg-surface-hover" : "hover:bg-surface-hover",
      )}
    >
      <span className="wrap-anywhere">{option.label}</span>
      {option.detail && <span className="text-xs text-fg-muted wrap-anywhere">{option.detail}</span>}
    </li>
  );

  const groupHeading = (id: string, text: string) => (
    <li role="presentation" id={id} className="px-3 text-xs font-semibold tracking-wider text-fg-subtle uppercase">
      {text}
    </li>
  );

  return (
    <div onKeyDown={onViewKeyDown}>
      {view.kind === "list" && (
        <>
          <input
            // The Dialog's showModal() focuses the first [autofocus] element, in the same step that opens it, so no
            // key typed right after opening is lost. React does not write autoFocus as an attribute, hence the ref.
            ref={(el) => {
              el?.setAttribute("autofocus", "");
              inputRef.current = el;
            }}
            type="search"
            role="combobox"
            aria-label={t.inputLabel}
            aria-autocomplete="list"
            aria-expanded={options.length > 0}
            aria-controls={listId}
            aria-activedescendant={current ? optionId(current) : undefined}
            autoComplete="off"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={onKeyDown}
            placeholder={t.placeholder}
            className="min-h-11 w-full rounded-lg border border-control bg-surface-raised px-3 text-sm text-fg outline-none focus:border-focus focus:ring-1 focus:ring-focus"
          />
          <div id={listId} role="listbox" aria-label={t.title} className="mt-3 max-h-[50dvh] space-y-3 overflow-y-auto">
            <ul role="group" aria-labelledby={`${listId}-destinations`} className="space-y-1">
              {groupHeading(`${listId}-destinations`, t.destinations)}
              {destinations.map(renderOption)}
              {destinations.length === 0 && (
                <li role="presentation" className="px-3 text-sm text-fg-muted">
                  {t.noDestinations}
                </li>
              )}
            </ul>
            {showTools && (
              <ul role="group" aria-labelledby={`${listId}-tools`} className="space-y-1">
                {groupHeading(`${listId}-tools`, t.tools)}
                {toolOptions.map(renderOption)}
                {toolOptions.length === 0 && (
                  <li role="presentation" className="px-3 text-sm text-fg-muted">
                    {t.noTools}
                  </li>
                )}
              </ul>
            )}
            <ul role="group" aria-labelledby={`${listId}-pending`} className="space-y-1">
              {groupHeading(`${listId}-pending`, t.pending)}
              {requests.map(renderOption)}
              {pendingNote && (
                <li role="presentation" className={clsx("px-3 text-sm", pending.status === "error" ? "text-danger-fg" : "text-fg-muted")}>
                  {pendingNote}
                </li>
              )}
              {pending.status === "done" && pending.truncated && query.trim() && (
                <li role="presentation" className="px-3 text-sm text-fg-muted">
                  {t.pendingTruncated}
                </li>
              )}
            </ul>
            {showPeople && (
              <ul role="group" aria-labelledby={`${listId}-people`} className="space-y-1">
                {groupHeading(`${listId}-people`, t.people)}
                {persons.map(renderOption)}
                {peopleNote && (
                  <li role="presentation" className={clsx("px-3 text-sm", search.status === "error" ? "text-danger-fg" : "text-fg-muted")}>
                    {peopleNote}
                  </li>
                )}
              </ul>
            )}
          </div>
        </>
      )}

      {view.kind === "request" && (
        <RequestView
          item={latest(view.item)}
          headingId={headingId}
          headingRef={headingRef}
          actionRefs={actionRefs}
          onAction={(action) => show({ kind: "confirm", item: view.item, action }, "comment")}
          onBack={() => backToList(view.item)}
          onOpen={onGo}
        />
      )}

      {view.kind === "confirm" && (
        <section aria-labelledby={headingId}>
          <h3 id={headingId} className="text-base font-semibold text-fg">
            {inbox.dialogs[view.action]}
          </h3>
          <p className="mt-1 text-sm text-fg-muted wrap-anywhere">
            {view.item.title} · {inbox.about(view.item.subjectName)}
          </p>
          <form onSubmit={confirm} className="mt-4 space-y-5" noValidate>
            {/* Named by the view's heading: entering the comment, a screen reader says which action it confirms. */}
            <div role="group" aria-labelledby={headingId}>
              <TextareaField
                ref={commentRef}
                label={view.action === "comment" ? inbox.dialogs.comment_label : inbox.dialogs.comment_optional}
                name="comment"
                rows={3}
                maxLength={4000}
                required={view.action === "comment"}
              />
            </div>
            {error && (
              <p role="alert" className="text-sm text-danger-fg">
                {error}
              </p>
            )}
            <div className="flex flex-wrap gap-3 pt-1">
              <Button ref={submitRef} type="submit" className="flex-1" loading={acting}>
                {inbox.actions[view.action]}
              </Button>
              <Button
                variant="secondary"
                onClick={() => show({ kind: "request", item: view.item }, { action: view.action })}
                disabled={acting}
              >
                {inbox.dialogs.keep}
              </Button>
            </div>
          </form>
        </section>
      )}

      <p aria-live="polite" className="sr-only">
        {announcement}
      </p>
    </div>
  );
}

function RequestView({
  item,
  headingId,
  headingRef,
  actionRefs,
  onAction,
  onBack,
  onOpen,
}: {
  item: PendingItem;
  headingId: string;
  headingRef: React.RefObject<HTMLHeadingElement | null>;
  actionRefs: React.RefObject<Map<PaletteAction, HTMLButtonElement>>;
  onAction: (action: PaletteAction) => void;
  onBack: () => void;
  onOpen: () => void;
}) {
  const actions = paletteActions(item.actions);
  return (
    <section aria-labelledby={headingId}>
      <h3 id={headingId} ref={headingRef} tabIndex={-1} className="text-base font-semibold text-fg wrap-anywhere focus:outline-none">
        {item.title}
      </h3>
      <p className="mt-1 text-sm text-fg-muted wrap-anywhere">{inbox.about(item.subjectName)}</p>
      <p className="mt-2 flex flex-wrap items-center gap-2 text-sm text-fg-muted">
        {inbox.roles[item.role]}
        <Badge enumName="workflow_request_status" value={item.status} />
      </p>
      {actions.length > 0 ? (
        <div className="mt-4 flex flex-wrap gap-3">
          {actions.map((action) => (
            <Button
              key={action}
              ref={(el) => {
                if (el) actionRefs.current.set(action, el);
                else actionRefs.current.delete(action);
              }}
              variant={VARIANT[action]}
              onClick={() => onAction(action)}
            >
              {inbox.actions[action]}
            </Button>
          ))}
        </div>
      ) : (
        <p className="mt-4 text-sm text-fg-muted">{inbox.detail.noActions}</p>
      )}
      {hasDetailOnlyActions(item.actions) && <p className="mt-3 text-sm text-fg-muted">{t.detailOnly}</p>}
      <div className="mt-5 flex flex-wrap gap-3 border-t border-line pt-4">
        <ButtonLink href={`/inbox/${item.id}`} variant="secondary" onClick={onOpen}>
          {t.openRequest}
        </ButtonLink>
        <Button variant="secondary" onClick={onBack}>
          {t.backToSearch}
        </Button>
      </div>
    </section>
  );
}
