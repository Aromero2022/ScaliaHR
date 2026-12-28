"use client";

import Link from "next/link";
import { useEffect, useRef, useState, useTransition } from "react";
import {
  addWorkflowParticipant,
  createWorkflowVersion,
  deleteWorkflowDraft,
  moveWorkflowStep,
  publishWorkflow,
  reloadWorkflowView,
  removeWorkflowParticipant,
  removeWorkflowStep,
  saveWorkflowStep,
  updateWorkflowDetails,
} from "@/app/(protected)/admin-center/workflows/actions";
import { BADGE_TONES, Badge } from "@/components/ui/badge";
import { Button, ButtonLink } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { InputField, SelectField, TextareaField } from "@/components/ui/field";
import { Table, type Column } from "@/components/ui/table";
import { useToast } from "@/components/ui/toast";
import { ENUM_LABELS, enumLabel, messages } from "@/lib/i18n/es-MX";
import { fullNavigate } from "@/lib/navigation/full-reload";
import type { ConfigResult, ParticipantRow, StepRow, Target, WorkflowView } from "@/lib/workflows/config";
import { AssigneeFields, readAssignee, type AssigneeInitial } from "./assignee-fields";

// D59 (PR 6): one version of a workflow. A draft is edited here: its details,
// its steps (who approves, in which order) and each step's contributors and
// CC; then it is published. A published or retired version is read only: a
// change starts a new draft version. Each change is a Server Action with the
// draft's updated_at as the administrator saw it; it returns the version as
// saved, which this view shows (no route render: see the Server Actions), and
// a toast says it. Dialogs follow D43; the steps are an ordered list (<ol>),
// moved with Subir/Bajar, whose new place a polite live region reads while the
// focus stays on the moved step. Errors of the actions outside a dialog stay
// next to the route (role="alert"), never in a toast.

const t = messages.workflowConfig;
const LIST = "/admin-center/workflows";
const ROUTE_HEADING = "workflow-route-heading";

type EditorData = WorkflowView;

type DialogState =
  | { kind: "details" }
  | { kind: "step"; step?: StepRow; place?: number }
  | { kind: "participant"; step: StepRow; place: number }
  | { kind: "removeStep"; step: StepRow; place: number }
  | { kind: "publish" }
  | { kind: "delete" };

function personName(target: Extract<Target, { assigneeType: "person" }>): string {
  return target.person ? `${target.person.firstName} ${target.person.lastName}` : t.target.unavailable;
}

/** Who a target names, in words: the manager, the role, the group or the person. */
export function targetText(target: Target): string {
  switch (target.assigneeType) {
    case "rbp_role":
      return target.name ? t.target.role(target.name) : t.target.unavailable;
    case "dynamic_group":
      return target.name ? t.target.group(target.name) : t.target.unavailable;
    case "person":
      return personName(target);
    default:
      return enumLabel("workflow_assignee_type", target.assigneeType);
  }
}

/** A person who could not act today is marked (workflow_publish refuses them). */
function TargetFlag({ target }: { target: Target }) {
  if (target.assigneeType !== "person" || !target.person || target.person.canAct) return null;
  return (
    <span className={`ml-2 inline-block rounded-full px-2.5 py-0.5 text-xs font-medium ${BADGE_TONES.warning.className}`}>
      {target.person.hasAccount ? t.target.inactive : t.target.noAccount}
    </span>
  );
}

function assigneeInitial(target: Target): AssigneeInitial {
  switch (target.assigneeType) {
    case "rbp_role":
      return { assigneeType: "rbp_role", roleId: target.roleId };
    case "dynamic_group":
      return { assigneeType: "dynamic_group", groupId: target.groupId };
    case "person":
      return {
        assigneeType: "person",
        person: target.person
          ? { id: target.userId, first_name: target.person.firstName, last_name: target.person.lastName, email: target.person.email ?? undefined }
          : null,
      };
    default:
      return { assigneeType: target.assigneeType };
  }
}

/** The draft changed or is no longer one: what the page shows is stale, and so is its updated_at. */
function isStale(error: string): boolean {
  return error.startsWith(messages.workflowErrors.draftChanged) || error.startsWith(messages.workflowErrors.notDraft);
}

/** Focuses the first of these elements that exists and is enabled. */
function focusFirst(ids: string[]): void {
  for (const id of ids) {
    const el = document.getElementById(id);
    if (el && !(el instanceof HTMLButtonElement && el.disabled)) {
      el.focus();
      return;
    }
  }
}

/**
 * `canEdit`: the person holds admin.manage_workflows at edit (D66, PR 5f). At view the editor reads: no action
 * changes the version, and a draft is shown as it is.
 */
export function WorkflowEditor({ initial, canEdit }: { initial: WorkflowView; canEdit: boolean }) {
  const toast = useToast();
  const [data, setData] = useState(initial);
  const [dialog, setDialog] = useState<DialogState | null>(null);
  const [session, setSession] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [moved, setMoved] = useState("");
  const [pending, startTransition] = useTransition();
  // D70: the new version's page is loading in full; until it replaces this one, «Nueva versión» stays busy.
  const [leaving, setLeaving] = useState(false);
  const focusAfter = useRef<string[] | null>(null);
  const { definition } = data;
  const isDraft = definition.status === "draft";
  const editable = canEdit && isDraft;
  const token = { definitionId: definition.id, updatedAt: definition.updatedAt };

  /** The version as the database now has it, from an edit's result; false (and the alert says so) when it could not be read. */
  function show(view: WorkflowView | null): view is WorkflowView {
    if (view) {
      setData(view);
      return true;
    }
    setError(t.viewStale);
    return false;
  }

  /** Reads the version again after «the draft changed»; null when done, else the text that says why it could not. */
  async function reload(): Promise<string | null> {
    try {
      const result = await reloadWorkflowView({ definitionId: definition.id });
      if (!result.success) return result.error;
      setData(result.data.view);
      return null;
    } catch {
      return t.reloadFailed;
    }
  }

  // Once the change is on the page (the transition is over), the focus goes where the change left it. Not while a
  // dialog is open: the page is inert behind it, and its closing would then put the focus back on its opener.
  useEffect(() => {
    if (pending || dialog !== null || !focusAfter.current) return;
    focusFirst(focusAfter.current);
    focusAfter.current = null;
  });

  function open(state: DialogState) {
    setError(null);
    setSession((n) => n + 1);
    setDialog(state);
  }

  /** An action outside a dialog. On an error the focus goes back to what started it (`from`), next to the alert. */
  function run<T>(from: string[], action: () => Promise<ConfigResult<T>>, after: (data: T) => void) {
    setError(null);
    startTransition(async () => {
      let result: ConfigResult<T>;
      try {
        result = await action();
      } catch {
        setError(t.failed);
        focusAfter.current = [...from, ROUTE_HEADING];
        return;
      }
      if (!result.success) {
        setError(result.error);
        focusAfter.current = [...from, ROUTE_HEADING];
        if (isStale(result.error)) {
          const failed = await reload();
          if (failed) setError(failed);
        }
        return;
      }
      after(result.data);
    });
  }

  function move(step: StepRow, direction: "up" | "down") {
    setMoved("");
    run(
      [`${direction}-${step.id}`, `${direction === "up" ? "down" : "up"}-${step.id}`],
      () => moveWorkflowStep({ ...token, stepId: step.id, direction }),
      ({ place, view }) => {
        // Announced only once the new order is on the screen.
        if (!show(view)) return;
        setMoved(t.steps.moved(place, view.steps.length, targetText(step.target)));
        focusAfter.current = [`${direction}-${step.id}`, `${direction === "up" ? "down" : "up"}-${step.id}`];
      },
    );
  }

  function removeParticipant(participant: ParticipantRow, stepId: string) {
    run(
      [`remove-${participant.id}`, `participant-${stepId}`],
      () => removeWorkflowParticipant({ ...token, participantId: participant.id }),
      ({ view }) => {
        if (!show(view)) return;
        toast.success(t.saved);
        focusAfter.current = [`participant-${stepId}`, ROUTE_HEADING];
      },
    );
  }

  function newVersion() {
    run(
      ["new-version"],
      () => createWorkflowVersion({ code: definition.code }),
      // D70: the new version's page says it, once it has loaded.
      (created) => {
        setLeaving(true);
        fullNavigate(`${LIST}/${created.definitionId}`, t.newVersionDone(created.version));
      },
    );
  }

  const f = t.fields;
  const versionColumns: Column<WorkflowView["versions"][number]>[] = [
    {
      key: "version",
      header: t.versions.columns.version,
      className: "px-card py-row font-medium text-fg",
      cell: (v) =>
        v.id === definition.id ? (
          <span>
            {t.versionLabel(v.version)} <span className="text-fg-muted">({t.versions.current})</span>
          </span>
        ) : (
          <Link href={`${LIST}/${v.id}`} className="inline-flex min-h-11 items-center text-accent-fg underline-offset-4 hover:underline">
            {t.versionLabel(v.version)}
          </Link>
        ),
    },
    { key: "status", header: t.versions.columns.status, cell: (v) => <Badge enumName="workflow_definition_status" value={v.status} /> },
    { key: "published", header: t.versions.columns.publishedAt, cell: (v) => v.publishedAtText },
    { key: "retired", header: t.versions.columns.retiredAt, cell: (v) => v.retiredAtText },
  ];

  return (
    <>
      <div data-glass-strip className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <h1 className="text-2xl font-bold text-fg wrap-anywhere">{definition.name}</h1>
          <p className="mt-1 text-sm text-fg-muted">{t.versionLabel(definition.version)}</p>
        </div>
        <Badge enumName="workflow_definition_status" value={definition.status} />
      </div>

      <div data-glass-strip className="flex flex-wrap gap-3">
        {editable ? (
          <>
            <Button onClick={() => open({ kind: "publish" })} disabled={pending}>
              {t.actions.publish}
            </Button>
            <Button variant="secondary" onClick={() => open({ kind: "details" })} disabled={pending}>
              {t.actions.editDetails}
            </Button>
            <Button variant="danger" onClick={() => open({ kind: "delete" })} disabled={pending}>
              {t.actions.deleteDraft}
            </Button>
          </>
        ) : data.draft ? (
          <ButtonLink href={`${LIST}/${data.draft.id}`}>{t.actions.openDraft(data.draft.version)}</ButtonLink>
        ) : definition.status === "published" && canEdit ? (
          <Button id="new-version" onClick={newVersion} loading={pending || leaving}>
            {t.actions.newVersion}
          </Button>
        ) : data.published ? (
          <ButtonLink href={`${LIST}/${data.published.id}`} variant="secondary">
            {t.actions.openPublished(data.published.version)}
          </ButtonLink>
        ) : null}
      </div>

      <p className="rounded-lg border border-line bg-surface-raised px-4 py-3 text-sm text-fg-muted">
        {t.notices[definition.status]}
        {!canEdit && <> {t.notices.readOnly}</>}
      </p>

      <dl data-glass-card className="grid grid-cols-1 gap-4 rounded-xl border border-line bg-surface p-card text-sm sm:grid-cols-2">
        <div>
          <dt className="text-fg-subtle">{f.code}</dt>
          <dd className="mt-1 font-mono text-fg wrap-anywhere">{definition.code}</dd>
        </div>
        <div>
          <dt className="text-fg-subtle">{f.objectType}</dt>
          <dd className="mt-1 font-mono text-fg wrap-anywhere">{definition.objectType}</dd>
        </div>
        <div className="sm:col-span-2">
          <dt className="text-fg-subtle">{f.description}</dt>
          <dd className="mt-1 whitespace-pre-line text-fg wrap-anywhere">
            {definition.description ?? <span className="text-fg-muted">{f.noDescription}</span>}
          </dd>
        </div>
        {definition.publishedAt && (
          <div>
            <dt className="text-fg-subtle">{f.publishedAt}</dt>
            <dd className="mt-1 text-fg">
              <time dateTime={definition.publishedAt}>{definition.publishedAtText}</time>
            </dd>
          </div>
        )}
        {definition.retiredAt && (
          <div>
            <dt className="text-fg-subtle">{f.retiredAt}</dt>
            <dd className="mt-1 text-fg">
              <time dateTime={definition.retiredAt}>{definition.retiredAtText}</time>
            </dd>
          </div>
        )}
        <div>
          <dt className="text-fg-subtle">{f.updatedAt}</dt>
          <dd className="mt-1 text-fg">
            <time dateTime={definition.updatedAt}>{definition.updatedAtText}</time>
          </dd>
        </div>
      </dl>

      <section aria-labelledby={ROUTE_HEADING} className="space-y-4">
        <h2 id={ROUTE_HEADING} tabIndex={-1} data-glass-strip className="text-lg font-semibold text-fg outline-none">
          {t.steps.heading}
        </h2>
        {error && !dialog && (
          <p role="alert" className="rounded-lg border border-danger-line bg-danger-subtle px-4 py-3 text-sm text-danger-fg">
            {error}
          </p>
        )}
        <p aria-live="polite" className="sr-only">
          {moved}
        </p>
        {data.steps.length === 0 ? (
          <p data-glass-strip className="text-sm text-fg-muted">{editable ? t.steps.empty : t.steps.nobody}</p>
        ) : (
          <ol className="space-y-4">
            {data.steps.map((step, index) => (
              <StepItem
                key={step.id}
                step={step}
                place={index + 1}
                last={index === data.steps.length - 1}
                editable={editable}
                pending={pending}
                onMove={(direction) => move(step, direction)}
                onEdit={() => open({ kind: "step", step, place: index + 1 })}
                onRemove={() => open({ kind: "removeStep", step, place: index + 1 })}
                onAddParticipant={() => open({ kind: "participant", step, place: index + 1 })}
                onRemoveParticipant={(participant) => removeParticipant(participant, step.id)}
              />
            ))}
          </ol>
        )}
        {editable && (
          <div data-glass-strip>
            <Button variant="secondary" onClick={() => open({ kind: "step" })} disabled={pending}>
              {t.steps.add}
            </Button>
          </div>
        )}
      </section>

      {/* Before the last section: a closed <dialog> takes no room, and the page's last section keeps no margin. */}
      <EditorDialog
        key={session}
        state={dialog}
        data={data}
        onClose={() => setDialog(null)}
        onStale={reload}
        onDone={(focus, view) => {
          setDialog(null);
          if (view !== undefined) show(view);
          if (focus) focusAfter.current = focus;
        }}
      />

      <section aria-labelledby="workflow-versions-heading" className="space-y-3">
        <h2 id="workflow-versions-heading" data-glass-strip className="text-lg font-semibold text-fg">
          {t.versions.heading}
        </h2>
        <div data-glass-card className="rounded-xl border border-line bg-surface">
          <Table caption={t.versions.caption} columns={versionColumns} rows={data.versions} rowKey={(v) => v.id} empty={t.versions.empty} />
        </div>
      </section>
    </>
  );
}

function StepItem({
  step,
  place,
  last,
  editable,
  pending,
  onMove,
  onEdit,
  onRemove,
  onAddParticipant,
  onRemoveParticipant,
}: {
  step: StepRow;
  place: number;
  last: boolean;
  editable: boolean;
  pending: boolean;
  onMove: (direction: "up" | "down") => void;
  onEdit: () => void;
  onRemove: () => void;
  onAddParticipant: () => void;
  onRemoveParticipant: (participant: ParticipantRow) => void;
}) {
  const s = t.steps;
  const groups = [
    { role: "contributor" as const, label: s.contributors },
    { role: "cc" as const, label: s.cc },
  ];
  return (
    <li data-glass-card className="rounded-xl border border-line bg-surface p-4 sm:p-card-sm">
      <h3 className="text-base font-semibold text-fg">{s.label(place)}</h3>
      <dl className="mt-3 space-y-3 text-sm">
        <div>
          <dt className="font-medium text-fg-muted">{s.approver}</dt>
          <dd className="mt-1 text-fg">
            {targetText(step.target)}
            <TargetFlag target={step.target} />
          </dd>
        </div>
        {groups.map(({ role, label }) => {
          const people = step.participants.filter((p) => p.participantRole === role);
          return (
            <div key={role}>
              <dt className="font-medium text-fg-muted">{label}</dt>
              <dd className="mt-1 text-fg">
                {people.length === 0 ? (
                  <span className="text-fg-muted">{s.nobody}</span>
                ) : (
                  <ul className="space-y-1">
                    {people.map((participant) => (
                      <li key={participant.id} className="flex min-h-11 flex-wrap items-center gap-x-2">
                        <span className="min-w-0 wrap-anywhere">
                          {targetText(participant.target)}
                          <TargetFlag target={participant.target} />
                        </span>
                        {editable && (
                          <Button
                            id={`remove-${participant.id}`}
                            variant="ghost"
                            className="px-3"
                            aria-label={s.removeParticipantLabel(targetText(participant.target))}
                            onClick={() => onRemoveParticipant(participant)}
                            disabled={pending}
                          >
                            {s.removeParticipant}
                          </Button>
                        )}
                      </li>
                    ))}
                  </ul>
                )}
              </dd>
            </div>
          );
        })}
      </dl>
      {editable && (
        <div className="mt-4 flex flex-wrap gap-2">
          <Button id={`up-${step.id}`} variant="secondary" aria-label={s.moveUpLabel(place)} onClick={() => onMove("up")} disabled={pending || place === 1}>
            {s.moveUp}
          </Button>
          <Button id={`down-${step.id}`} variant="secondary" aria-label={s.moveDownLabel(place)} onClick={() => onMove("down")} disabled={pending || last}>
            {s.moveDown}
          </Button>
          <Button id={`edit-${step.id}`} variant="secondary" aria-label={s.editLabel(place)} onClick={onEdit} disabled={pending}>
            {s.edit}
          </Button>
          <Button id={`participant-${step.id}`} variant="secondary" aria-label={s.addParticipantLabel(place)} onClick={onAddParticipant} disabled={pending}>
            {s.addParticipant}
          </Button>
          <Button variant="ghost" aria-label={s.removeLabel(place)} onClick={onRemove} disabled={pending}>
            {s.remove}
          </Button>
        </div>
      )}
    </li>
  );
}

/** Every dialog of the editor; a new one (key) each time one opens. */
type Outcome = { message: string; focus?: string[]; to?: string; view?: WorkflowView | null };

function EditorDialog({
  state,
  data,
  onClose,
  onStale,
  onDone,
}: {
  state: DialogState | null;
  data: EditorData;
  onClose: () => void;
  onStale: () => Promise<string | null>;
  onDone: (focus?: string[], view?: WorkflowView | null) => void;
}) {
  const toast = useToast();
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<Outcome | null>(null);
  const [pending, startTransition] = useTransition();
  const formRef = useRef<HTMLFormElement>(null);
  const { definition } = data;
  const token = { definitionId: definition.id, updatedAt: definition.updatedAt };

  // The first field takes the focus, not the close button (the Dialog has opened it: a child's effects run first).
  // A confirmation of something that cannot be undone starts on «Conservar», so an extra Enter changes nothing.
  useEffect(() => {
    if (!state) return;
    const first =
      state.kind === "delete" || state.kind === "removeStep"
        ? "[data-keep]"
        : "input:not([type=hidden]), select, textarea, [role=combobox], button[type=submit]";
    formRef.current?.querySelector<HTMLElement>(first)?.focus();
  }, [state]);

  // Closed once the action is over, with the version as saved. Once: the parent's callbacks change on every render.
  const reported = useRef(false);
  useEffect(() => {
    if (!done || pending || reported.current) return;
    reported.current = true;
    // D70: to another page (a deleted draft goes to the list), that page says it once it has loaded; the Dialog
    // stays busy until it replaces this one.
    if (done.to) {
      fullNavigate(done.to, done.message);
      return;
    }
    toast.success(done.message);
    onDone(done.focus, done.view);
  }, [done, pending, toast, onDone]);

  function submit<T>(action: () => Promise<ConfigResult<T>>, success: (data: T) => Outcome) {
    setError(null);
    startTransition(async () => {
      let result: ConfigResult<T>;
      try {
        result = await action();
      } catch {
        setError(t.failed);
        return;
      }
      if (!result.success) {
        setError(result.error);
        // The version is read again behind the dialog, so the next try carries the draft on screen.
        if (isStale(result.error)) {
          const failed = await onStale();
          if (failed) setError(failed);
        }
        return;
      }
      setDone(success(result.data));
    });
  }

  function handleSubmit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (!state) return;
    const form = new FormData(e.currentTarget);
    switch (state.kind) {
      case "details":
        return submit(
          () => updateWorkflowDetails({ ...token, name: String(form.get("name") ?? ""), description: String(form.get("description") ?? "") }),
          ({ view }) => ({ message: t.saved, view }),
        );
      case "step": {
        const target = readAssignee(form);
        if (!target) return setError(t.stepDialog.required);
        return submit(
          () => saveWorkflowStep({ ...token, ...(state.step ? { stepId: state.step.id } : {}), target }),
          ({ stepId, view }) => ({ message: t.saved, focus: [`edit-${stepId}`, ROUTE_HEADING], view }),
        );
      }
      case "participant": {
        const target = readAssignee(form);
        if (!target) return setError(t.participantDialog.required);
        const participantRole = String(form.get("participant_role") ?? "");
        return submit(
          () => addWorkflowParticipant({ ...token, stepId: state.step.id, participantRole, target }),
          ({ view }) => ({ message: t.saved, view }),
        );
      }
      case "removeStep":
        return submit(
          () => removeWorkflowStep({ ...token, stepId: state.step.id }),
          ({ view }) => ({ message: t.saved, focus: [ROUTE_HEADING], view }),
        );
      case "publish":
        return submit(
          () => publishWorkflow(token),
          // «Publicar» is gone once the version is published: the focus goes to the route's heading.
          ({ version, view }) => ({ message: t.publishDialog.done(version), focus: [ROUTE_HEADING], view }),
        );
      case "delete":
        return submit(
          () => deleteWorkflowDraft(token),
          () => ({ message: t.deleteDialog.done, to: LIST }),
        );
    }
  }

  const title = !state
    ? ""
    : {
        details: t.detailsDialog.title,
        step: state.kind === "step" && state.step && state.place ? t.stepDialog.editTitle(state.place) : t.stepDialog.addTitle,
        participant: state.kind === "participant" ? t.participantDialog.title(state.place) : "",
        removeStep: state.kind === "removeStep" ? t.removeStepDialog.title(state.place) : "",
        publish: t.publishDialog.title(definition.version),
        delete: t.deleteDialog.title,
      }[state.kind];

  return (
    <Dialog open={state !== null} onClose={onClose} title={title} busy={pending || done !== null}>
      {state && (
        <form ref={formRef} onSubmit={handleSubmit} className="space-y-5" noValidate>
          {state.kind === "details" && (
            <>
              <InputField label={t.create.name} name="name" required maxLength={200} defaultValue={definition.name} autoComplete="off" />
              <TextareaField label={t.create.description} name="description" rows={3} maxLength={2000} defaultValue={definition.description ?? ""} />
            </>
          )}
          {state.kind === "step" && (
            <AssigneeFields
              typeLabel={t.stepDialog.assigneeType}
              personLabel={t.stepDialog.personSearch}
              roles={data.roles}
              groups={data.groups}
              initial={state.step ? assigneeInitial(state.step.target) : undefined}
            />
          )}
          {state.kind === "participant" && (
            <>
              <SelectField label={t.participantDialog.participantRole} name="participant_role" defaultValue="contributor" required className="min-h-11">
                {(["contributor", "cc"] as const).map((role) => (
                  <option key={role} value={role}>
                    {ENUM_LABELS.workflow_participant_role[role]}
                  </option>
                ))}
              </SelectField>
              <AssigneeFields
                typeLabel={t.participantDialog.assigneeType}
                personLabel={t.participantDialog.personSearch}
                roles={data.roles}
                groups={data.groups}
              />
            </>
          )}
          {state.kind === "removeStep" && <p className="text-sm text-fg-muted">{t.removeStepDialog.body}</p>}
          {state.kind === "delete" && <p className="text-sm text-fg-muted">{t.deleteDialog.body}</p>}
          {state.kind === "publish" && (
            <p className="text-sm text-fg-muted">
              {data.published
                ? t.publishDialog.replaces(definition.version, data.published.version)
                : t.publishDialog.first(definition.version)}
            </p>
          )}
          {error && (
            <p role="alert" className="text-sm text-danger-fg">
              {error}
            </p>
          )}
          <div className="flex flex-wrap gap-3 pt-1">
            <Button
              type="submit"
              className="flex-1"
              variant={state.kind === "delete" || state.kind === "removeStep" ? "danger" : "primary"}
              loading={pending}
              disabled={done !== null}
            >
              {
                {
                  details: t.detailsDialog.submit,
                  step: t.stepDialog.submit,
                  participant: t.participantDialog.submit,
                  removeStep: t.removeStepDialog.confirm,
                  publish: t.publishDialog.confirm,
                  delete: t.deleteDialog.confirm,
                }[state.kind]
              }
            </Button>
            <Button data-keep variant="secondary" onClick={onClose} disabled={pending || done !== null}>
              {state.kind === "delete" || state.kind === "removeStep" ? t.keep : t.cancel}
            </Button>
          </div>
        </form>
      )}
    </Dialog>
  );
}
