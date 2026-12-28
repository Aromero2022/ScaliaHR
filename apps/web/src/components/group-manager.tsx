"use client";

import { useEffect, useId, useMemo, useRef, useState } from "react";
import { messages } from "@/lib/i18n/es-MX";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { InputField } from "@/components/ui/field";
import { useToast } from "@/components/ui/toast";
import { LoadError } from "@/components/ui/load-error";
import GroupEditor from "@/components/group-editor";
import type { GroupCriteria } from "@/lib/rbp/groups";
import type { CriteriaOptions, GroupsView, ManagedGroupView } from "@/lib/rbp/groups-view";
import { copyGroupAction, deactivateGroupAction, type GroupActionResult } from "@/app/(protected)/admin-center/manage-groups/actions";

// D63 (Phase 11, PR 2b): «Gestionar grupos», as SuccessFactors' Manage
// Permission Groups. Create and edit in an editor on the page; copy and
// deactivate in the Dialog of D43. «Todos los empleados» is listed but has no
// actions: the system keeps it. Every action returns the groups as saved,
// shown in place (no revalidation, rule of PR 103); the database decides.

const t = messages.groups;

interface Props {
  initialView: GroupsView;
  /** D45: the request id message of a list that could not be read. */
  groupsError?: string | null;
  optionsError?: string | null;
}

type Editing = { groupId: string | null } | null;

const groupButtonId = (groupId: string) => `group-${groupId}`;

/** «Departamento: Ventas o Finanzas y Tiene reportes directos», from the option names. */
function criteriaSummary(criteria: GroupCriteria, names: Map<string, string>): string {
  const parts: string[] = [];
  const add = (label: string, ids: string[]) => {
    if (ids.length > 0) parts.push(`${label}: ${ids.map((id) => names.get(id) ?? messages.common.empty).join(t.criteria.summaryOr)}`);
  };
  add(t.criteria.department, criteria.departmentIds);
  add(t.criteria.location, criteria.locationIds);
  add(t.criteria.position, criteria.positionIds);
  add(t.criteria.legalEntity, criteria.legalEntityIds);
  if (criteria.hasDirectReports) parts.push(t.criteria.hasDirectReports);
  return parts.length > 0 ? parts.join(t.criteria.summaryJoin) : t.criteria.any;
}

export default function GroupManager({ initialView, groupsError = null, optionsError = null }: Props) {
  const [view, setView] = useState(initialView);
  const [stale, setStale] = useState(false);
  const [expanded, setExpanded] = useState<string | null>(null);
  const [editing, setEditing] = useState<Editing>(null);
  const [copying, setCopying] = useState<ManagedGroupView | null>(null);
  const [deactivating, setDeactivating] = useState<ManagedGroupView | null>(null);
  const focusAfter = useRef<string | null>(null);
  const toast = useToast();
  const newGroupId = useId();

  const optionNames = useMemo(() => optionMap(view.options), [view.options]);

  // After a save, a copy or a deactivation the focus goes to the group (or to
  // «Nuevo grupo» when the group is not in the list, e.g. the list could not be
  // read again); the deps cover the stale branch, where view does not change.
  useEffect(() => {
    if (editing || copying || deactivating || !focusAfter.current) return;
    (document.getElementById(focusAfter.current) ?? document.getElementById(newGroupId))?.focus();
    focusAfter.current = null;
  }, [editing, copying, deactivating, view, stale, expanded, newGroupId]);

  function applySaved(result: Extract<GroupActionResult, { success: true }>, message: string) {
    if (result.data.view) {
      setView(result.data.view);
      setStale(false);
    } else {
      setStale(true);
    }
    setExpanded(result.data.groupId);
    focusAfter.current = groupButtonId(result.data.groupId);
    toast.success(message);
  }

  const editingGroup = editing?.groupId ? view.groups.find((g) => g.id === editing.groupId) ?? null : null;
  const canWrite = !groupsError && !optionsError;

  return (
    <div className="space-y-section">
      {stale && (
        <p role="alert" className="rounded-lg border border-warning-line bg-warning-subtle px-4 py-2 text-sm text-warning-fg">
          {t.errors.viewStale}
        </p>
      )}
      {optionsError && <LoadError message={optionsError} />}

      {editing ? (
        <GroupEditor
          key={editing.groupId ?? "new"}
          group={editingGroup}
          options={view.options}
          onCancel={() => setEditing(null)}
          onSaved={(result, name) => {
            applySaved(result, editing.groupId ? t.editor.updated(name) : t.editor.created(name));
            setEditing(null);
          }}
        />
      ) : (
        <div data-glass-card className="rounded-xl border border-line bg-surface">
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-line px-card py-4">
            <h2 className="text-lg font-semibold text-fg">{t.heading(groupsError ? null : view.groups.length)}</h2>
            {canWrite && (
              <Button
                id={newGroupId}
                onClick={() => {
                  focusAfter.current = newGroupId;
                  setEditing({ groupId: null });
                }}
              >
                {t.newGroup}
              </Button>
            )}
          </div>
          {groupsError ? (
            <div className="p-4 md:p-card">
              <LoadError message={groupsError} />
            </div>
          ) : (
            <ul className="divide-y divide-line">
              {view.groups.map((group) => (
                <GroupRow
                  key={group.id}
                  group={group}
                  summary={criteriaSummary(group.criteria, optionNames)}
                  expanded={expanded === group.id}
                  canWrite={canWrite}
                  onToggle={() => setExpanded(expanded === group.id ? null : group.id)}
                  onEdit={() => {
                    focusAfter.current = groupButtonId(group.id);
                    setEditing({ groupId: group.id });
                  }}
                  onCopy={() => setCopying(group)}
                  onDeactivate={() => setDeactivating(group)}
                />
              ))}
              {view.groups.length === 0 && (
                <li className="px-6 py-8 text-center">
                  <p className="text-sm text-fg-subtle">{t.noGroups}</p>
                </li>
              )}
            </ul>
          )}
        </div>
      )}

      <CopyGroupDialog
        group={copying}
        onClose={() => setCopying(null)}
        onCopied={(result, name) => {
          setCopying(null);
          applySaved(result, t.copyDialog.copied(name));
        }}
      />
      <DeactivateGroupDialog
        group={deactivating}
        onClose={() => setDeactivating(null)}
        onDeactivated={(result, name) => {
          setDeactivating(null);
          if (result.data.view) setView(result.data.view);
          else setStale(true);
          setExpanded(null);
          focusAfter.current = newGroupId;
          toast.success(t.deactivateDialog.deactivated(name));
        }}
      />
    </div>
  );
}

function optionMap(options: CriteriaOptions): Map<string, string> {
  return new Map(
    [...options.departments, ...options.locations, ...options.positions, ...options.legalEntities].map((o) => [o.id, o.name]),
  );
}

function GroupRow({
  group,
  summary,
  expanded,
  canWrite,
  onToggle,
  onEdit,
  onCopy,
  onDeactivate,
}: {
  group: ManagedGroupView;
  summary: string;
  expanded: boolean;
  canWrite: boolean;
  onToggle: () => void;
  onEdit: () => void;
  onCopy: () => void;
  onDeactivate: () => void;
}) {
  const panelId = `${groupButtonId(group.id)}-panel`;
  return (
    <li>
      <button
        id={groupButtonId(group.id)}
        type="button"
        onClick={onToggle}
        aria-expanded={expanded}
        aria-controls={panelId}
        className="flex min-h-11 w-full flex-wrap items-center gap-x-4 gap-y-2 px-4 py-4 text-left transition hover:bg-surface-hover md:px-card md:py-row"
      >
        <span className="block min-w-0 flex-1 basis-48">
          <span className="flex flex-wrap items-center gap-2">
            <span className="font-medium text-fg">{group.name}</span>
            <span className="rounded-full bg-surface-raised px-2 py-0.5 text-xs text-fg-muted">{t.kind[group.kind]}</span>
            {group.isSystem && <span className="rounded-full bg-info-subtle px-2 py-0.5 text-xs text-info-fg">{t.systemBadge}</span>}
          </span>
          <span className="block text-sm text-fg-muted">{group.description ?? t.noDescription}</span>
        </span>
        <span className="flex flex-wrap items-center gap-x-4 gap-y-1 text-sm text-fg-subtle">
          <span>{t.membersCount(group.memberCount)}</span>
          <svg
            aria-hidden="true"
            className={`h-4 w-4 transition ${expanded ? "rotate-180" : ""}`}
            fill="none"
            viewBox="0 0 24 24"
            strokeWidth={2}
            stroke="currentColor"
          >
            <path strokeLinecap="round" strokeLinejoin="round" d="M19.5 8.25l-7.5 7.5-7.5-7.5" />
          </svg>
        </span>
      </button>

      {expanded && (
        <div id={panelId} className="border-t border-line bg-canvas px-4 py-4 md:px-card">
          {group.isSystem ? (
            <p className="text-sm text-fg-muted">{t.systemHint}</p>
          ) : group.kind === "dynamic" ? (
            <div>
              <h3 className="mb-2 text-sm font-semibold text-fg-muted">{t.editor.criteriaHeading}</h3>
              <p className="text-sm text-fg">{summary}</p>
            </div>
          ) : (
            <div>
              <h3 className="mb-2 text-sm font-semibold text-fg-muted">{t.editor.membersHeading}</h3>
              {group.members.length === 0 ? (
                <p className="text-sm text-fg-subtle">{t.editor.noMembers}</p>
              ) : (
                <ul className="flex flex-wrap gap-2">
                  {group.members.map((m) => (
                    <li key={m.userId} className="rounded-lg bg-surface-raised px-3 py-1.5 text-xs text-fg-muted">
                      {m.name}
                    </li>
                  ))}
                </ul>
              )}
            </div>
          )}
          {canWrite && !group.isSystem && (
            <div role="group" aria-label={t.rowActions(group.name)} className="mt-4 flex flex-wrap gap-3">
              <Button variant="secondary" onClick={onEdit} aria-label={t.actionOn(t.edit, group.name)}>
                {t.edit}
              </Button>
              <Button variant="secondary" onClick={onCopy} aria-label={t.actionOn(t.copy, group.name)}>
                {t.copy}
              </Button>
              <Button variant="ghost" onClick={onDeactivate} aria-label={t.actionOn(t.deactivate, group.name)}>
                {t.deactivate}
              </Button>
            </div>
          )}
        </div>
      )}
    </li>
  );
}

function CopyGroupDialog({
  group,
  onClose,
  onCopied,
}: {
  group: ManagedGroupView | null;
  onClose: () => void;
  onCopied: (result: Extract<GroupActionResult, { success: true }>, name: string) => void;
}) {
  const d = t.copyDialog;
  // The name typed for this group; until then, the default one (derived, so the field is never empty for a render).
  const [typed, setTyped] = useState<{ groupId: string; name: string } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const name = group ? (typed?.groupId === group.id ? typed.name : d.defaultName(group.name)) : "";

  useEffect(() => {
    setTyped(null);
    setError(null);
  }, [group]);

  async function submit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!group || saving) return;
    setSaving(true);
    setError(null);
    const result = await copyGroupAction({ groupId: group.id, name });
    setSaving(false);
    if (!result.success) {
      setError(result.error);
      return;
    }
    onCopied(result, name.trim());
  }

  return (
    <Dialog open={group !== null} onClose={onClose} title={group ? d.title(group.name) : d.submit} busy={saving}>
      <form onSubmit={submit} className="space-y-5">
        <InputField
          label={d.name}
          hint={d.hint}
          required
          maxLength={120}
          value={name}
          onChange={(ev) => group && setTyped({ groupId: group.id, name: ev.target.value })}
        />
        {error && (
          <p role="alert" className="rounded-lg border border-danger-line bg-danger-subtle px-4 py-2 text-sm text-danger-fg">
            {error}
          </p>
        )}
        <div className="flex flex-wrap gap-3 pt-1">
          <Button type="submit" className="flex-1" loading={saving} disabled={name.trim() === ""}>
            {d.submit}
          </Button>
          <Button variant="secondary" onClick={onClose} disabled={saving}>
            {messages.common.cancel}
          </Button>
        </div>
      </form>
    </Dialog>
  );
}

function DeactivateGroupDialog({
  group,
  onClose,
  onDeactivated,
}: {
  group: ManagedGroupView | null;
  onClose: () => void;
  onDeactivated: (result: Extract<GroupActionResult, { success: true }>, name: string) => void;
}) {
  const d = t.deactivateDialog;
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  useEffect(() => setError(null), [group]);

  async function confirm() {
    if (!group || saving) return;
    setSaving(true);
    setError(null);
    const result = await deactivateGroupAction({ groupId: group.id, updatedAt: group.updatedAt });
    setSaving(false);
    if (!result.success) {
      setError(result.error);
      return;
    }
    onDeactivated(result, group.name);
  }

  return (
    <Dialog open={group !== null} onClose={onClose} title={group ? d.title(group.name) : d.submit} busy={saving}>
      <div className="space-y-5">
        <p className="text-sm text-fg-muted">{d.body}</p>
        {error && (
          <p role="alert" className="rounded-lg border border-danger-line bg-danger-subtle px-4 py-2 text-sm text-danger-fg">
            {error}
          </p>
        )}
        <div className="flex flex-wrap gap-3 pt-1">
          <Button variant="danger" className="flex-1" loading={saving} onClick={confirm}>
            {d.submit}
          </Button>
          <Button variant="secondary" onClick={onClose} disabled={saving}>
            {messages.common.cancel}
          </Button>
        </div>
      </div>
    </Dialog>
  );
}
