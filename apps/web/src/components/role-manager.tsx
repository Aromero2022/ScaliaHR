"use client";

import { useEffect, useId, useMemo, useRef, useState } from "react";
import { messages } from "@/lib/i18n/es-MX";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { InputField } from "@/components/ui/field";
import { useToast } from "@/components/ui/toast";
import { LoadError } from "@/components/ui/load-error";
import RoleEditor, { Problems, permissionLabel, populationLabel } from "@/components/role-editor";
import { copyProblems, type Writer } from "@/lib/rbp/rules";
import type { GroupView, RoleView, RolesView } from "@/lib/rbp/view";
import { copyRoleAction, deactivateRoleAction, type RoleActionResult } from "@/app/(protected)/admin-center/manage-roles/actions";

// D63 (Phase 11, PR 2a): «Gestionar roles» with the real CRUD, which replaces
// D43's simulation. Create and edit in an editor on the page (the catalog's
// permissions grouped by category and module, and the role's grants); copy
// and deactivate in a dialog. The editor checks a change with the same rules
// as the database (lib/rbp/rules.ts) and blocks saving what a safeguard would
// refuse, naming why; the database still decides. Every action returns the
// roles as saved, shown in place (no revalidation, rule of PR 103).

const t = messages.roles;
const e = t.editor;

interface Props {
  initialView: RolesView;
  /** D45: the request id message of a list that could not be read; that list shows it instead of rows. */
  rolesError?: string | null;
  groupsError?: string | null;
}

type Editing = { roleId: string | null } | null;

export default function RoleManager({ initialView, rolesError = null, groupsError = null }: Props) {
  const [view, setView] = useState(initialView);
  const [stale, setStale] = useState(false);
  const [expandedRole, setExpandedRole] = useState<string | null>(null);
  const [editing, setEditing] = useState<Editing>(null);
  const [copying, setCopying] = useState<RoleView | null>(null);
  const [deactivating, setDeactivating] = useState<RoleView | null>(null);
  // Where focus goes back to when the editor closes: the control that opened it, or the role it saved.
  const focusAfter = useRef<string | null>(null);
  const toast = useToast();
  const newRoleId = useId();

  const groupsById = useMemo(() => new Map(view.groups.map((g) => [g.id, g])), [view.groups]);

  useEffect(() => {
    if (editing || !focusAfter.current) return;
    document.getElementById(focusAfter.current)?.focus();
    focusAfter.current = null;
  }, [editing, view]);

  /** A saved action: the roles as saved, or a note that they could not be shown. */
  function applySaved(result: Extract<RoleActionResult, { success: true }>, message: string) {
    if (result.data.view) {
      setView(result.data.view);
      setStale(false);
    } else {
      setStale(true);
    }
    setExpandedRole(result.data.roleId);
    focusAfter.current = roleButtonId(result.data.roleId);
    toast.success(message);
  }

  const editingRole = editing?.roleId ? view.roles.find((r) => r.id === editing.roleId) ?? null : null;

  return (
    <div className="space-y-section">
      {stale && (
        <p role="alert" className="rounded-lg border border-warning-line bg-warning-subtle px-4 py-2 text-sm text-warning-fg">
          {t.errors.viewStale}
        </p>
      )}

      {editing ? (
        <RoleEditor
          key={editing.roleId ?? "new"}
          role={editingRole}
          groups={view.groups}
          writer={view.writer}
          onCancel={() => setEditing(null)}
          onSaved={(result, name) => {
            applySaved(result, editing.roleId ? e.updated(name) : e.created(name));
            setEditing(null);
          }}
        />
      ) : (
        <div data-glass-card className="rounded-xl border border-line bg-surface">
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-line px-card py-4">
            <h2 className="text-lg font-semibold text-fg">{t.rolesHeading(rolesError ? null : view.roles.length)}</h2>
            {!rolesError && !groupsError && (
              <Button
                id={newRoleId}
                onClick={() => {
                  focusAfter.current = newRoleId;
                  setEditing({ roleId: null });
                }}
              >
                {t.newRole}
              </Button>
            )}
          </div>

          {rolesError ? (
            <div className="p-4 md:p-card">
              <LoadError message={rolesError} />
            </div>
          ) : (
            <ul className="divide-y divide-line">
              {view.roles.map((role) => (
                <RoleRow
                  key={role.id}
                  role={role}
                  groupsById={groupsById}
                  expanded={expandedRole === role.id}
                  canEdit={!groupsError}
                  onToggle={() => setExpandedRole(expandedRole === role.id ? null : role.id)}
                  onEdit={() => {
                    focusAfter.current = roleButtonId(role.id);
                    setEditing({ roleId: role.id });
                  }}
                  onCopy={() => setCopying(role)}
                  onDeactivate={() => setDeactivating(role)}
                />
              ))}
              {view.roles.length === 0 && (
                <li className="px-6 py-8 text-center">
                  <p className="text-sm text-fg-subtle">{t.noRoles}</p>
                </li>
              )}
            </ul>
          )}
        </div>
      )}

      {!editing && <GroupList groups={view.groups} error={groupsError} />}

      <CopyRoleDialog
        role={copying}
        writer={view.writer}
        onClose={() => setCopying(null)}
        onCopied={(result, name) => {
          setCopying(null);
          applySaved(result, t.copyDialog.copied(name));
        }}
      />
      <DeactivateRoleDialog
        role={deactivating}
        onClose={() => setDeactivating(null)}
        onDeactivated={(result, name) => {
          setDeactivating(null);
          if (result.data.view) setView(result.data.view);
          else setStale(true);
          setExpandedRole(null);
          focusAfter.current = newRoleId;
          toast.success(t.deactivateDialog.deactivated(name));
        }}
      />
    </div>
  );
}

const roleButtonId = (roleId: string) => `role-${roleId}`;

function RoleIcon({ admin }: { admin: boolean }) {
  return admin ? (
    <svg aria-hidden="true" className="h-5 w-5 text-warning-fg" fill="none" viewBox="0 0 24 24" strokeWidth={1.5} stroke="currentColor">
      <path
        strokeLinecap="round"
        strokeLinejoin="round"
        d="M9 12.75L11.25 15 15 9.75m-3-7.036A11.959 11.959 0 013.598 6 11.99 11.99 0 003 9.749c0 5.592 3.824 10.29 9 11.623 5.176-1.332 9-6.03 9-11.622 0-1.31-.21-2.571-.598-3.751h-.152c-3.196 0-6.1-1.248-8.25-3.285z"
      />
    </svg>
  ) : (
    <svg aria-hidden="true" className="h-5 w-5 text-fg-muted" fill="none" viewBox="0 0 24 24" strokeWidth={1.5} stroke="currentColor">
      <path
        strokeLinecap="round"
        strokeLinejoin="round"
        d="M15.75 5.25a3 3 0 013 3m3 0a6 6 0 01-7.029 5.912c-.563-.097-1.159.026-1.563.43L10.5 17.25H8.25v2.25H6v2.25H2.25v-2.818c0-.597.237-1.17.659-1.591l6.499-6.499c.404-.404.527-1 .43-1.563A6 6 0 1121.75 8.25z"
      />
    </svg>
  );
}

function RoleRow({
  role,
  groupsById,
  expanded,
  canEdit,
  onToggle,
  onEdit,
  onCopy,
  onDeactivate,
}: {
  role: RoleView;
  groupsById: Map<string, GroupView>;
  expanded: boolean;
  canEdit: boolean;
  onToggle: () => void;
  onEdit: () => void;
  onCopy: () => void;
  onDeactivate: () => void;
}) {
  const panelId = `${roleButtonId(role.id)}-panel`;
  return (
    <li>
      <button
        id={roleButtonId(role.id)}
        type="button"
        onClick={onToggle}
        aria-expanded={expanded}
        aria-controls={panelId}
        className="flex min-h-11 w-full flex-wrap items-center gap-x-4 gap-y-2 px-4 py-4 text-left transition hover:bg-surface-hover md:px-card md:py-row"
      >
        {/* Only phrasing content inside a button: spans laid out as blocks. The text takes at least 12rem
            before the counts wrap below it, so at 200 % text no word is wider than its box (WCAG 1.4.4). */}
        <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg bg-surface-raised">
          <RoleIcon admin={role.isAdminRole} />
        </span>
        <span className="block min-w-0 flex-1 basis-48">
          <span className="flex flex-wrap items-center gap-2">
            <span className="font-medium text-fg">{role.name}</span>
            {role.isAdminRole && (
              <span className="rounded-full bg-warning-subtle px-2 py-0.5 text-[0.625rem] font-medium text-warning-fg">{t.adminBadge}</span>
            )}
          </span>
          <span className="block text-sm text-fg-muted">{role.description ?? t.noDescription}</span>
        </span>
        <span className="flex flex-wrap items-center gap-x-4 gap-y-1 text-sm text-fg-subtle">
          <span>{t.permissionsCount(role.permissions.length)}</span>
          <span>{t.grantsCount(role.grants.length)}</span>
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
          <div className="grid grid-cols-1 gap-section lg:grid-cols-2">
            <div>
              <h3 className="mb-3 text-sm font-semibold text-fg-muted">{e.permissionsHeading}</h3>
              {role.permissions.length === 0 ? (
                <p className="text-sm text-fg-subtle">{t.noPermissions}</p>
              ) : (
                <ul className="flex flex-wrap gap-2">
                  {role.permissions.map((p) => (
                    <li key={p.id} className="rounded-lg bg-surface-raised px-3 py-1.5 text-xs text-fg-muted">
                      {permissionLabel(p)}
                    </li>
                  ))}
                </ul>
              )}
            </div>
            <div>
              <h3 className="mb-3 text-sm font-semibold text-fg-muted">{t.grants}</h3>
              {role.grants.length === 0 ? (
                <p className="text-sm text-fg-subtle">{t.noGrants}</p>
              ) : (
                <ul className="space-y-2">
                  {role.grants.map((g) => (
                    <li key={g.id} className="rounded-lg bg-surface-raised px-3 py-2 text-xs">
                      <p>
                        <span className="text-fg-muted">{t.grantedGroup}</span>{" "}
                        <span className="font-medium text-fg">{groupsById.get(g.groupId)?.name ?? messages.common.empty}</span>
                      </p>
                      <p className="mt-1">
                        <span className="text-fg-muted">{t.targetPopulation}</span>{" "}
                        <span className="font-medium text-fg">{populationLabel(g.population)}</span>
                      </p>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </div>
          {canEdit && (
            <div role="group" aria-label={t.rowActions(role.name)} className="mt-4 flex flex-wrap gap-3">
              <Button variant="secondary" onClick={onEdit} aria-label={t.actionOn(t.edit, role.name)}>
                {t.edit}
              </Button>
              <Button variant="secondary" onClick={onCopy} aria-label={t.actionOn(t.copy, role.name)}>
                {t.copy}
              </Button>
              <Button variant="ghost" onClick={onDeactivate} aria-label={t.actionOn(t.deactivate, role.name)}>
                {t.deactivate}
              </Button>
            </div>
          )}
        </div>
      )}
    </li>
  );
}

function GroupList({ groups, error }: { groups: GroupView[]; error: string | null }) {
  return (
    <div data-glass-card className="rounded-xl border border-line bg-surface">
      <div className="border-b border-line px-card py-4">
        <h2 className="text-lg font-semibold text-fg">{t.groupsHeading(error ? null : groups.length)}</h2>
      </div>
      {error ? (
        <div className="p-4 md:p-card">
          <LoadError message={error} />
        </div>
      ) : (
        <ul className="divide-y divide-line">
          {groups.map((g) => (
            <li key={g.id} className="flex flex-wrap items-center gap-x-4 gap-y-2 px-4 py-4 md:px-card md:py-row">
              <div className="min-w-0 flex-1">
                <p className="font-medium text-fg">{g.name}</p>
                <p className="text-sm text-fg-muted">{g.description ?? t.noDescription}</p>
              </div>
            </li>
          ))}
          {groups.length === 0 && (
            <li className="px-6 py-8 text-center">
              <p className="text-sm text-fg-subtle">{t.noGroups}</p>
            </li>
          )}
        </ul>
      )}
    </div>
  );
}

function CopyRoleDialog({
  role,
  writer,
  onClose,
  onCopied,
}: {
  role: RoleView | null;
  writer: Writer;
  onClose: () => void;
  onCopied: (result: Extract<RoleActionResult, { success: true }>, name: string) => void;
}) {
  const d = t.copyDialog;
  const problemsId = useId();
  // The name typed for this role; until then, the default one. Derived, not set by an effect: the
  // field is never empty for a render (the submit button would flash disabled).
  const [typed, setTyped] = useState<{ roleId: string; name: string } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const name = role ? (typed?.roleId === role.id ? typed.name : d.defaultName(role.name)) : "";

  useEffect(() => {
    setTyped(null);
    setError(null);
  }, [role]);

  const problems = role ? copyProblems(role.permissions, writer) : [];

  async function submit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!role || problems.length > 0 || saving) return;
    setSaving(true);
    setError(null);
    const result = await copyRoleAction({ roleId: role.id, name });
    setSaving(false);
    if (!result.success) {
      setError(result.error);
      return;
    }
    onCopied(result, name.trim());
  }

  return (
    <Dialog open={role !== null} onClose={onClose} title={role ? d.title(role.name) : d.submit} busy={saving}>
      <form onSubmit={submit} className="space-y-5">
        <InputField
          label={d.name}
          hint={d.hint}
          required
          maxLength={120}
          value={name}
          onChange={(ev) => role && setTyped({ roleId: role.id, name: ev.target.value })}
        />
        <Problems problems={problems} id={problemsId} />
        {error && (
          <p role="alert" className="rounded-lg border border-danger-line bg-danger-subtle px-4 py-2 text-sm text-danger-fg">
            {error}
          </p>
        )}
        <div className="flex flex-wrap gap-3 pt-1">
          <Button
            type="submit"
            className="flex-1"
            loading={saving}
            disabled={problems.length > 0 || name.trim() === ""}
            aria-describedby={problems.length > 0 ? problemsId : undefined}
          >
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

function DeactivateRoleDialog({
  role,
  onClose,
  onDeactivated,
}: {
  role: RoleView | null;
  onClose: () => void;
  onDeactivated: (result: Extract<RoleActionResult, { success: true }>, name: string) => void;
}) {
  const d = t.deactivateDialog;
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  useEffect(() => setError(null), [role]);

  const inUse = role ? role.grants.length : 0;

  async function confirm() {
    if (!role || inUse > 0 || saving) return;
    setSaving(true);
    setError(null);
    const result = await deactivateRoleAction({ roleId: role.id, updatedAt: role.updatedAt });
    setSaving(false);
    if (!result.success) {
      setError(result.error);
      return;
    }
    onDeactivated(result, role.name);
  }

  return (
    <Dialog open={role !== null} onClose={onClose} title={role ? d.title(role.name) : d.submit} busy={saving}>
      <div className="space-y-5">
        <p className="text-sm text-fg-muted">{d.body}</p>
        {inUse > 0 && (
          <p className="rounded-lg border border-warning-line bg-warning-subtle px-4 py-2 text-sm text-warning-fg">{d.inUse(inUse)}</p>
        )}
        {error && (
          <p role="alert" className="rounded-lg border border-danger-line bg-danger-subtle px-4 py-2 text-sm text-danger-fg">
            {error}
          </p>
        )}
        <div className="flex flex-wrap gap-3 pt-1">
          <Button variant="danger" className="flex-1" loading={saving} disabled={inUse > 0} onClick={confirm}>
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
