"use client";

import { useId, useState } from "react";
import PersonSearch, { type PersonOption } from "@/components/person-search";
import { SelectField } from "@/components/ui/field";
import { ENUM_LABELS, messages } from "@/lib/i18n/es-MX";
import type { AssigneeTargetInput, AssigneeType } from "@/lib/workflows/config";

// D59 (PR 6): who approves a step, or who takes part in it. The type decides
// the one target it needs (none for the two managers; a role, a group or a
// person otherwise, as the CHECK workflow_*_assignee_target asks). The form
// reads assignee_type, role_id, group_id and user_id; the Server Action
// validates them with zod.

const t = messages.workflowConfig;
// The server's ASSIGNEE_TYPES, which this client module cannot import (server-only); config-schemas.test.ts keeps them equal.
export const ASSIGNEE_TYPE_OPTIONS = ["direct_manager", "second_manager", "rbp_role", "dynamic_group", "person"] as const satisfies readonly AssigneeType[];
export type AssigneeTypeOption = (typeof ASSIGNEE_TYPE_OPTIONS)[number];

export interface AssigneeInitial {
  assigneeType: AssigneeTypeOption;
  roleId?: string;
  groupId?: string;
  person?: PersonOption | null;
}

export function AssigneeFields({
  typeLabel,
  personLabel,
  roles,
  groups,
  initial,
}: {
  typeLabel: string;
  personLabel: string;
  roles: { id: string; name: string }[];
  groups: { id: string; name: string }[];
  initial?: AssigneeInitial;
}) {
  const [type, setType] = useState<AssigneeTypeOption>(initial?.assigneeType ?? "direct_manager");
  const personLabelId = useId();
  const d = t.stepDialog;

  return (
    <>
      <SelectField
        label={typeLabel}
        name="assignee_type"
        value={type}
        onChange={(e) => setType(e.target.value as AssigneeTypeOption)}
        required
        className="min-h-11"
      >
        {ASSIGNEE_TYPE_OPTIONS.map((option) => (
          <option key={option} value={option}>
            {ENUM_LABELS.workflow_assignee_type[option]}
          </option>
        ))}
      </SelectField>
      {type === "rbp_role" &&
        (roles.length > 0 ? (
          <SelectField label={d.role} name="role_id" defaultValue={initial?.roleId ?? ""} required className="min-h-11">
            <option value="">{d.choose}</option>
            {roles.map((role) => (
              <option key={role.id} value={role.id}>
                {role.name}
              </option>
            ))}
          </SelectField>
        ) : (
          <p className="text-sm text-fg-muted">{d.noRoles}</p>
        ))}
      {type === "dynamic_group" &&
        (groups.length > 0 ? (
          <SelectField label={d.group} name="group_id" defaultValue={initial?.groupId ?? ""} required className="min-h-11">
            <option value="">{d.choose}</option>
            {groups.map((group) => (
              <option key={group.id} value={group.id}>
                {group.name}
              </option>
            ))}
          </SelectField>
        ) : (
          <p className="text-sm text-fg-muted">{d.noGroups}</p>
        ))}
      {type === "person" && (
        <div data-person-field role="group" aria-labelledby={personLabelId}>
          <p id={personLabelId} className="mb-2 block text-sm font-medium text-fg-muted">
            {d.person}
            <span aria-hidden="true" className="text-danger-fg"> *</span>
          </p>
          <PersonSearch name="user_id" label={personLabel} showEmail initial={initial?.person ?? null} />
        </div>
      )}
    </>
  );
}

/** The target the form names, in the shape the Server Action's zod schema takes, or null when one is missing. */
export function readAssignee(form: FormData): AssigneeTargetInput | null {
  const type = String(form.get("assignee_type") ?? "");
  const value = (key: string) => String(form.get(key) ?? "").trim();
  switch (type) {
    case "direct_manager":
    case "second_manager":
      return { assigneeType: type };
    case "rbp_role":
      return value("role_id") ? { assigneeType: "rbp_role", roleId: value("role_id") } : null;
    case "dynamic_group":
      return value("group_id") ? { assigneeType: "dynamic_group", groupId: value("group_id") } : null;
    case "person":
      return value("user_id") ? { assigneeType: "person", userId: value("user_id") } : null;
    default:
      return null;
  }
}
