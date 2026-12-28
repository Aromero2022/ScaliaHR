"use client";

import { useEffect, useId, useMemo, useRef, useState } from "react";
import { enumLabel, messages } from "@/lib/i18n/es-MX";
import { Button } from "@/components/ui/button";
import { InputField, SelectField, TextareaField } from "@/components/ui/field";
import { RBP_CATALOG, RBP_MODULES, pairId, type CatalogEntry, type RbpCategory } from "@/lib/rbp/catalog";
import { GRANTABLE_POPULATIONS, roleProblems, type GrantablePopulation, type Pair, type RoleProblem, type Writer } from "@/lib/rbp/rules";
import type { GroupView, RoleView } from "@/lib/rbp/view";
import { createRoleAction, updateRoleAction, type RoleActionResult } from "@/app/(protected)/admin-center/manage-roles/actions";

// D63 (Phase 11, PR 2a): the editor of «Gestionar roles», a view of its own
// that takes the list's place while it is open. The catalog's permissions
// grouped by category (user, administrator) and module, with their es-MX
// labels; the role's grants to the existing groups, with the populations a
// new grant may target («Mismo departamento (heredado)» is only shown); and,
// before saving, what a safeguard would refuse (lib/rbp/rules.ts, the same
// rules as the database), which blocks the save and names why.

const t = messages.roles;
const e = t.editor;

export const permissionLabel = (pair: Pair): string =>
  (messages.rbp.permissions as Record<string, Record<string, string>>)[pair.key]?.[pair.action] ?? pairId(pair);
export const populationLabel = (population: string): string => enumLabel("target_population_type", population);

export function problemText(problem: RoleProblem): string {
  switch (problem.kind) {
    case "notInCatalog":
      return e.problem.notInCatalog(permissionLabel(problem.pair));
    case "notHeld":
      return problem.population === null
        ? e.problem.notHeld(permissionLabel(problem.pair))
        : e.problem.notHeldFor(permissionLabel(problem.pair), populationLabel(problem.population));
    case "adminRoleNeedsAdmin":
      return e.problem.adminRoleNeedsAdmin;
    case "systemGroup":
      return problem.pair === null
        ? e.problem.systemGroupAdminRole
        : e.problem.systemGroup(permissionLabel(problem.pair), populationLabel(problem.population ?? "all"));
    case "hubNeedsAccess":
      return e.problem.hubNeedsAccess(permissionLabel(problem.pair));
  }
}

/** The problems a draft would be refused for, as a list the screen reader hears when it changes. */
export function Problems({ problems, id }: { problems: RoleProblem[]; id: string }) {
  return (
    <div id={id} aria-live="polite">
      {problems.length > 0 && (
        <div className="rounded-lg border border-warning-line bg-warning-subtle px-4 py-3 text-sm text-warning-fg">
          <p className="font-semibold">{e.problemsHeading}</p>
          <ul className="mt-2 list-disc space-y-1 pl-5">
            {problems.map((problem) => (
              <li key={JSON.stringify(problem)}>{problemText(problem)}</li>
            ))}
          </ul>
          <p className="mt-2">{e.blocked}</p>
        </div>
      )}
    </div>
  );
}

const CATEGORIES: readonly RbpCategory[] = ["user", "admin"];

function PermissionPicker({ selected, onToggle }: { selected: Set<string>; onToggle: (entry: CatalogEntry) => void }) {
  const baseId = useId();
  return (
    <div className="space-y-5">
      {CATEGORIES.map((category) => (
        <fieldset key={category} className="rounded-lg border border-line p-4">
          <legend className="px-1 text-sm font-semibold text-fg">{e.categories[category]}</legend>
          <div className="space-y-4">
            {RBP_MODULES.map((module) => {
              const entries = RBP_CATALOG.filter((c) => c.category === category && c.module === module);
              if (entries.length === 0) return null;
              return (
                <fieldset key={module}>
                  <legend className="mb-1 text-xs font-semibold uppercase tracking-wide text-fg-subtle">{messages.rbp.modules[module]}</legend>
                  <ul className="grid grid-cols-1 gap-x-4 md:grid-cols-2">
                    {entries.map((entry) => {
                      const inputId = `${baseId}-${pairId(entry)}`;
                      return (
                        <li key={pairId(entry)}>
                          <label htmlFor={inputId} className="flex min-h-11 items-center gap-3 text-sm text-fg">
                            <input
                              id={inputId}
                              type="checkbox"
                              checked={selected.has(pairId(entry))}
                              onChange={() => onToggle(entry)}
                              className="h-4 w-4 shrink-0 rounded-sm border-control bg-surface-raised text-accent-fg focus:ring-focus"
                            />
                            <span>
                              {permissionLabel(entry)}
                              {/* A real space, so the name is said «… (sensible)» and not glued to the label. */}
                              {entry.sensitive && <> <span className="text-xs text-fg-subtle">({e.sensitive})</span></>}
                            </span>
                          </label>
                        </li>
                      );
                    })}
                  </ul>
                </fieldset>
              );
            })}
          </div>
        </fieldset>
      ))}
    </div>
  );
}

interface NewGrant {
  groupId: string;
  population: GrantablePopulation;
}

export default function RoleEditor({
  role,
  groups,
  writer,
  onCancel,
  onSaved,
}: {
  role: RoleView | null;
  groups: GroupView[];
  writer: Writer;
  onCancel: () => void;
  onSaved: (result: Extract<RoleActionResult, { success: true }>, name: string) => void;
}) {
  const headingRef = useRef<HTMLHeadingElement>(null);
  // After adding or removing a grant, its button is gone or disabled: the focus goes back to «Grupo» (WCAG 2.4.3).
  const groupRef = useRef<HTMLSelectElement>(null);
  const problemsId = useId();
  const original = useMemo(
    () => new Set((role?.permissions ?? []).filter((p) => p.fieldKey === null).map(pairId)),
    [role],
  );
  const fieldScoped = (role?.permissions ?? []).filter((p) => p.fieldKey !== null).length;
  const [name, setName] = useState(role?.name ?? "");
  const [description, setDescription] = useState(role?.description ?? "");
  const [selected, setSelected] = useState<Set<string>>(() => new Set(original));
  const [kept, setKept] = useState<Set<string>>(() => new Set((role?.grants ?? []).map((g) => g.id)));
  const [added, setAdded] = useState<NewGrant[]>([]);
  const [pickGroup, setPickGroup] = useState("");
  const [pickPopulation, setPickPopulation] = useState<GrantablePopulation | "">("");
  const [pickError, setPickError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    headingRef.current?.focus();
  }, []);

  const groupsById = useMemo(() => new Map(groups.map((g) => [g.id, g])), [groups]);
  const keptGrants = (role?.grants ?? []).filter((g) => kept.has(g.id));
  const permissions = [...selected].map((id) => {
    const [key, action] = id.split(":") as [string, Pair["action"]];
    return { key, action, isNew: !original.has(id) };
  });
  const problems = roleProblems(
    {
      isAdminRole: role?.isAdminRole ?? false,
      permissions,
      grants: [
        ...keptGrants.map((g) => ({ population: g.population, isSystem: groupsById.get(g.groupId)?.isSystem ?? false, isNew: false })),
        ...added.map((g) => ({ population: g.population, isSystem: groupsById.get(g.groupId)?.isSystem ?? false, isNew: true })),
      ],
    },
    writer,
  );

  function toggle(entry: CatalogEntry) {
    setSelected((current) => {
      const next = new Set(current);
      if (next.has(pairId(entry))) next.delete(pairId(entry));
      else next.add(pairId(entry));
      return next;
    });
  }

  function addGrant() {
    if (!pickGroup || !pickPopulation) return;
    const exists =
      added.some((g) => g.groupId === pickGroup && g.population === pickPopulation) ||
      keptGrants.some((g) => g.groupId === pickGroup && g.population === pickPopulation);
    if (exists) {
      setPickError(e.grantExists);
      return;
    }
    setAdded((current) => [...current, { groupId: pickGroup, population: pickPopulation }]);
    setPickGroup("");
    setPickPopulation("");
    setPickError(null);
    groupRef.current?.focus();
  }

  async function save(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (problems.length > 0 || saving) return;
    setSaving(true);
    setError(null);
    const body = {
      name,
      description,
      permissions: permissions.map(({ key, action }) => ({ key, action })),
      grants: added,
    };
    const result = role
      ? await updateRoleAction({ ...body, roleId: role.id, updatedAt: role.updatedAt, keepGrantIds: [...kept] })
      : await createRoleAction(body);
    setSaving(false);
    if (!result.success) {
      setError(result.error);
      return;
    }
    onSaved(result, name.trim());
  }

  const grantRows = [
    ...keptGrants.map((g) => ({ id: g.id, groupId: g.groupId, population: g.population as string, isNew: false })),
    ...added.map((g, index) => ({ id: `new-${index}`, groupId: g.groupId, population: g.population as string, isNew: true })),
  ];

  return (
    <section aria-labelledby={`${problemsId}-heading`} data-glass-card className="rounded-xl border border-line bg-surface">
      <div className="border-b border-line px-4 py-4 md:px-card">
        <h2 id={`${problemsId}-heading`} ref={headingRef} tabIndex={-1} className="text-lg font-semibold text-fg focus:outline-none">
          {role ? e.editTitle(role.name) : e.newTitle}
        </h2>
        {role?.isAdminRole && <p className="mt-1 text-sm text-warning-fg">{e.adminRoleReadOnly}</p>}
      </div>
      <form onSubmit={save} className="space-y-form-section px-4 py-card-sm md:px-card" aria-busy={saving || undefined}>
        <div className="grid grid-cols-1 gap-5 md:grid-cols-2">
          <InputField
            label={e.name}
            name="name"
            required
            maxLength={120}
            value={name}
            onChange={(ev) => setName(ev.target.value)}
            placeholder={e.namePlaceholder}
          />
          <TextareaField
            label={e.description}
            name="description"
            rows={2}
            maxLength={500}
            value={description}
            onChange={(ev) => setDescription(ev.target.value)}
            placeholder={e.descriptionPlaceholder}
          />
        </div>

        <div>
          <h3 className="mb-3 text-base font-semibold text-fg">{e.permissionsHeading}</h3>
          {fieldScoped > 0 && <p className="mb-3 text-sm text-fg-muted">{e.fieldScoped(fieldScoped)}</p>}
          <PermissionPicker selected={selected} onToggle={toggle} />
        </div>

        <div>
          <h3 className="text-base font-semibold text-fg">{e.grantsHeading}</h3>
          <p className="mb-3 text-sm text-fg-muted">{e.grantsHint}</p>
          {grantRows.length === 0 ? (
            <p className="mb-3 text-sm text-fg-subtle">{t.noGrants}</p>
          ) : (
            <ul className="mb-4 space-y-2">
              {grantRows.map((g) => {
                const group = groupsById.get(g.groupId);
                const groupName = group?.name ?? messages.common.empty;
                return (
                  <li key={g.id} className="flex flex-wrap items-center gap-3 rounded-lg bg-surface-raised px-3 py-2 text-sm">
                    <span className="min-w-0 flex-1">
                      <span className="font-medium text-fg">{groupName}</span>
                      {group?.isSystem && <span className="text-fg-subtle"> ({e.systemGroup})</span>}
                      <span className="text-fg-muted"> · {populationLabel(g.population)}</span>
                      {g.isNew && <> <span className="ml-1 rounded-full bg-info-subtle px-2 py-0.5 text-xs text-info-fg">{e.newGrant}</span></>}
                    </span>
                    <Button
                      variant="ghost"
                      aria-label={e.removeGrant(groupName, populationLabel(g.population))}
                      onClick={() => {
                        if (g.isNew) setAdded((current) => current.filter((_, index) => `new-${index}` !== g.id));
                        else
                          setKept((current) => {
                            const next = new Set(current);
                            next.delete(g.id);
                            return next;
                          });
                        groupRef.current?.focus();
                      }}
                    >
                      {e.remove}
                    </Button>
                  </li>
                );
              })}
            </ul>
          )}
          <div className="grid grid-cols-1 items-end gap-3 md:grid-cols-[1fr_1fr_auto]">
            <SelectField ref={groupRef} label={e.group} value={pickGroup} onChange={(ev) => setPickGroup(ev.target.value)} error={pickError}>
              <option value="">{e.choose}</option>
              {groups.map((g) => (
                <option key={g.id} value={g.id}>
                  {g.isSystem ? `${g.name} (${e.systemGroup})` : g.name}
                </option>
              ))}
            </SelectField>
            <SelectField
              label={e.population}
              value={pickPopulation}
              onChange={(ev) => setPickPopulation(ev.target.value as GrantablePopulation | "")}
            >
              <option value="">{e.choose}</option>
              {GRANTABLE_POPULATIONS.map((p) => (
                <option key={p} value={p}>
                  {populationLabel(p)}
                </option>
              ))}
            </SelectField>
            <Button variant="secondary" onClick={addGrant} disabled={!pickGroup || !pickPopulation}>
              {e.addGrant}
            </Button>
          </div>
        </div>

        <Problems problems={problems} id={problemsId} />
        {error && (
          <p role="alert" className="rounded-lg border border-danger-line bg-danger-subtle px-4 py-2 text-sm text-danger-fg">
            {error}
          </p>
        )}

        <div className="flex flex-wrap gap-3">
          <Button
            type="submit"
            loading={saving}
            disabled={problems.length > 0 || name.trim() === ""}
            aria-describedby={problems.length > 0 ? problemsId : undefined}
          >
            {e.save}
          </Button>
          <Button variant="secondary" onClick={onCancel} disabled={saving}>
            {messages.common.cancel}
          </Button>
        </div>
      </form>
    </section>
  );
}

