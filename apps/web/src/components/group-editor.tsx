"use client";

import { useEffect, useId, useRef, useState } from "react";
import { messages } from "@/lib/i18n/es-MX";
import { Button } from "@/components/ui/button";
import { InputField, TextareaField } from "@/components/ui/field";
import PersonSearch, { type PersonOption } from "@/components/person-search";
import type { GroupCriteria } from "@/lib/rbp/groups";
import type { CriteriaOption, CriteriaOptions, GroupMemberView, ManagedGroupView } from "@/lib/rbp/groups-view";
import {
  createGroupAction,
  previewGroupAction,
  updateGroupAction,
  type GroupActionResult,
} from "@/app/(protected)/admin-center/manage-groups/actions";

// D63 (Phase 11, PR 2b): the editor of «Gestionar grupos», a section of the
// page (not a dialog), like the role editor. A static group's people are
// picked with the people search, one after another; a dynamic group has
// criteria: within one criterion any option is enough (OR), and a person must
// meet every criterion chosen (AND). The preview shows only how many people
// match, «menos de 5» under 5, with the refresh's own definition.

const t = messages.groups;
const e = t.editor;
const c = t.criteria;

type Kind = "static" | "dynamic";
type ListKey = "departmentIds" | "locationIds" | "positionIds" | "legalEntityIds";

const LISTS: readonly { key: ListKey; label: string; option: keyof CriteriaOptions }[] = [
  { key: "departmentIds", label: c.department, option: "departments" },
  { key: "locationIds", label: c.location, option: "locations" },
  { key: "positionIds", label: c.position, option: "positions" },
  { key: "legalEntityIds", label: c.legalEntity, option: "legalEntities" },
];

const EMPTY: GroupCriteria = { departmentIds: [], locationIds: [], positionIds: [], legalEntityIds: [], hasDirectReports: false };

function criteriaCount(criteria: GroupCriteria): number {
  return LISTS.reduce((sum, l) => sum + criteria[l.key].length, 0) + (criteria.hasDirectReports ? 1 : 0);
}

type Preview = { state: "idle" } | { state: "loading" } | { state: "done"; count: number | null; for: string } | { state: "error"; message: string };

function CriterionPicker({
  label,
  options: all,
  saved,
  selected,
  onToggle,
}: {
  label: string;
  options: CriteriaOption[];
  /** The group's criteria as saved: a record no longer current stays listed while the group holds it (D66, PR 5b). */
  saved: string[];
  selected: string[];
  onToggle: (id: string) => void;
}) {
  const baseId = useId();
  const options = all.filter((o) => o.current || saved.includes(o.id));
  if (options.length === 0) return null;
  return (
    <fieldset className="rounded-lg border border-line p-4">
      <legend className="px-1 text-sm font-semibold text-fg">{label}</legend>
      <ul className="grid max-h-60 grid-cols-1 gap-x-4 overflow-y-auto md:grid-cols-2">
        {options.map((option) => {
          const inputId = `${baseId}-${option.id}`;
          return (
            <li key={option.id}>
              <label htmlFor={inputId} className="flex min-h-11 items-center gap-3 text-sm text-fg">
                <input
                  id={inputId}
                  type="checkbox"
                  checked={selected.includes(option.id)}
                  onChange={() => onToggle(option.id)}
                  className="h-4 w-4 shrink-0 rounded-sm border-control bg-surface-raised text-accent-fg focus:ring-focus"
                />
                <span className="min-w-0 wrap-anywhere">
                  {option.name}
                  {option.current ? null : messages.mdf.notCurrentSuffix}
                </span>
              </label>
            </li>
          );
        })}
      </ul>
    </fieldset>
  );
}

export default function GroupEditor({
  group,
  options,
  onCancel,
  onSaved,
}: {
  group: ManagedGroupView | null;
  options: CriteriaOptions;
  onCancel: () => void;
  onSaved: (result: Extract<GroupActionResult, { success: true }>, name: string) => void;
}) {
  const headingRef = useRef<HTMLHeadingElement>(null);
  const formId = useId();
  const kindName = useId();
  const [name, setName] = useState(group?.name ?? "");
  const [description, setDescription] = useState(group?.description ?? "");
  const [kind, setKind] = useState<Kind>(group?.kind ?? "static");
  const [members, setMembers] = useState<GroupMemberView[]>(group?.members ?? []);
  const [criteria, setCriteria] = useState<GroupCriteria>(group?.criteria ?? EMPTY);
  const [preview, setPreview] = useState<Preview>({ state: "idle" });
  const [notice, setNotice] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    headingRef.current?.focus();
  }, []);

  const criteriaKey = JSON.stringify(criteria);
  const noCriteria = kind === "dynamic" && criteriaCount(criteria) === 0;

  function toggle(key: ListKey, id: string) {
    setCriteria((current) => ({
      ...current,
      [key]: current[key].includes(id) ? current[key].filter((v) => v !== id) : [...current[key], id],
    }));
  }

  // Emptied first and set on the next frame, so the same message twice (the
  // same person chosen again) is announced again.
  function announce(message: string) {
    setNotice("");
    requestAnimationFrame(() => setNotice(message));
  }

  function addMember(person: PersonOption) {
    const label = `${person.first_name} ${person.last_name}`;
    if (members.some((m) => m.userId === person.id)) {
      announce(e.memberAlready(label));
      return;
    }
    setMembers((current) => [...current, { userId: person.id, name: label }]);
    announce(e.memberAdded(label));
  }

  async function runPreview() {
    if (noCriteria || preview.state === "loading") return;
    setPreview({ state: "loading" });
    const result = await previewGroupAction({ criteria });
    setPreview(result.success ? { state: "done", count: result.data.count, for: criteriaKey } : { state: "error", message: result.error });
  }

  async function save(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (noCriteria || saving) return;
    setSaving(true);
    setError(null);
    const membership = kind === "static" ? { kind, memberIds: members.map((m) => m.userId) } : { kind, criteria };
    const body = { name, description, membership };
    const result = group
      ? await updateGroupAction({ ...body, groupId: group.id, updatedAt: group.updatedAt })
      : await createGroupAction(body);
    setSaving(false);
    if (!result.success) {
      setError(result.error);
      return;
    }
    onSaved(result, name.trim());
  }

  const previewText =
    preview.state === "done"
      ? preview.for !== criteriaKey
        ? e.previewStale
        : preview.count === null
          ? e.previewFew
          : e.previewCount(preview.count)
      : preview.state === "error"
        ? preview.message
        : "";

  return (
    <section aria-labelledby={`${formId}-heading`} data-glass-card className="rounded-xl border border-line bg-surface">
      <div className="border-b border-line px-4 py-4 md:px-card">
        <h2 id={`${formId}-heading`} ref={headingRef} tabIndex={-1} className="text-lg font-semibold text-fg focus:outline-none">
          {group ? e.editTitle(group.name) : e.newTitle}
        </h2>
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
          />
        </div>

        <fieldset>
          <legend className="mb-1 text-base font-semibold text-fg">{e.kind}</legend>
          {group && <p className="mb-2 text-sm text-fg-muted">{e.kindFixed}</p>}
          <div className="flex flex-wrap gap-x-6">
            {(["static", "dynamic"] as const).map((k) => (
              <label key={k} className="flex min-h-11 items-center gap-3 text-sm text-fg">
                <input
                  type="radio"
                  name={kindName}
                  value={k}
                  checked={kind === k}
                  disabled={group !== null}
                  onChange={() => setKind(k)}
                  className="h-4 w-4 shrink-0 border-control bg-surface-raised text-accent-fg focus:ring-focus"
                />
                <span>
                  {/* A real space between the two spans, so the name is said «Dinámico · …» (the reader trims a leading one). */}
                  <span className="font-medium">{t.kind[k]}</span>{" "}
                  <span className="text-fg-muted">· {t.kindHint[k]}</span>
                </span>
              </label>
            ))}
          </div>
        </fieldset>

        {kind === "static" ? (
          <div>
            <h3 className="mb-3 text-base font-semibold text-fg">{e.membersHeading}</h3>
            <div id={`${formId}-members`} className="max-w-md">
              <PersonSearch name="member" label={e.addPerson} onChoose={addMember} />
            </div>
            <p aria-live="polite" className="sr-only">
              {notice}
            </p>
            {members.length === 0 ? (
              <p className="mt-3 text-sm text-fg-subtle">{e.noMembers}</p>
            ) : (
              <ul className="mt-3 space-y-2" aria-label={e.membersHeading}>
                {members.map((m) => (
                  <li key={m.userId} className="flex flex-wrap items-center gap-3 rounded-lg bg-surface-raised px-3 py-1 text-sm">
                    <span className="min-w-0 flex-1 wrap-anywhere text-fg">{m.name}</span>
                    <Button
                      variant="ghost"
                      aria-label={e.removeMember(m.name)}
                      onClick={() => {
                        setMembers((current) => current.filter((x) => x.userId !== m.userId));
                        announce(e.memberRemoved(m.name));
                        document.querySelector<HTMLInputElement>(`#${CSS.escape(formId)}-members input[role="combobox"]`)?.focus();
                      }}
                    >
                      {messages.roles.editor.remove}
                    </Button>
                  </li>
                ))}
              </ul>
            )}
          </div>
        ) : (
          <div>
            <h3 className="text-base font-semibold text-fg">{e.criteriaHeading}</h3>
            <p className="mb-3 text-sm text-fg-muted">{e.criteriaHint}</p>
            <div className="space-y-4">
              {LISTS.map((l) => (
                <CriterionPicker
                  key={l.key}
                  label={l.label}
                  options={options[l.option]}
                  saved={(group?.criteria ?? EMPTY)[l.key]}
                  selected={criteria[l.key]}
                  onToggle={(id) => toggle(l.key, id)}
                />
              ))}
              <label className="flex min-h-11 items-center gap-3 text-sm text-fg">
                <input
                  type="checkbox"
                  checked={criteria.hasDirectReports}
                  onChange={() => setCriteria((current) => ({ ...current, hasDirectReports: !current.hasDirectReports }))}
                  className="h-4 w-4 shrink-0 rounded-sm border-control bg-surface-raised text-accent-fg focus:ring-focus"
                />
                <span>{c.hasDirectReports}</span>
              </label>
            </div>
            {noCriteria && <p className="mt-3 text-sm text-warning-fg">{e.criteriaNone}</p>}
            <div className="mt-4 flex flex-wrap items-center gap-3">
              <Button variant="secondary" onClick={runPreview} loading={preview.state === "loading"} disabled={noCriteria}>
                {e.previewButton}
              </Button>
              <p aria-live="polite" className="text-sm text-fg-muted">
                {previewText}
              </p>
            </div>
          </div>
        )}

        {error && (
          <p role="alert" className="rounded-lg border border-danger-line bg-danger-subtle px-4 py-2 text-sm text-danger-fg">
            {error}
          </p>
        )}

        <div className="flex flex-wrap gap-3">
          <Button type="submit" loading={saving} disabled={noCriteria || name.trim() === ""}>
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
