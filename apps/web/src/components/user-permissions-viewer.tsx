"use client";

import { useEffect, useRef, useState } from "react";
import { messages } from "@/lib/i18n/es-MX";
import { Button } from "@/components/ui/button";
import { Table, type Column } from "@/components/ui/table";
import PersonSearch from "@/components/person-search";
import { permissionLabel, populationLabel } from "@/components/role-editor";
import type { UserPermissionRow } from "@/lib/rbp/user-permissions";
import { viewUserPermissionsAction } from "@/app/(protected)/admin-center/user-permissions/actions";

// D63 (Phase 11, PR 2b): «Ver permisos de usuario». Pick a person with the
// people search, then ask: each permission they hold is listed with its role,
// the group it reaches them through, on whom it applies and whether its module
// is active (a permission of an inactive module grants nothing). Each query
// is audited on the server.

const t = messages.userPermissions;

const COLUMNS: Column<UserPermissionRow>[] = [
  {
    key: "permission",
    header: t.columns.permission,
    className: "px-card py-row text-fg",
    cell: (r) => (
      <>
        {permissionLabel({ key: r.permissionKey, action: r.action })}
        {r.fieldKey && <span className="text-fg-subtle"> ({t.field(r.fieldKey)})</span>}
      </>
    ),
  },
  { key: "role", header: t.columns.role, cell: (r) => r.roleName },
  { key: "group", header: t.columns.group, cell: (r) => r.groupName },
  {
    key: "population",
    header: t.columns.population,
    cell: (r) => (r.population === "group" && r.targetGroupName ? t.targetGroup(r.targetGroupName) : populationLabel(r.population)),
  },
  {
    key: "module",
    header: t.columns.module,
    cell: (r) => (r.moduleActive ? t.moduleActive : <span className="text-warning-fg">{t.moduleInactive}</span>),
  },
];

export default function UserPermissionsViewer() {
  const formRef = useRef<HTMLFormElement>(null);
  const resultsRef = useRef<HTMLHeadingElement>(null);
  const [result, setResult] = useState<{ name: string; rows: UserPermissionRow[] } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  // Each successful answer (a new object) moves the focus to its heading once it is drawn («Ver permisos» was disabled while it loaded,
  // so the focus was on the body). An effect, not the next frame: a frame can come before React draws the answer.
  useEffect(() => {
    if (result) resultsRef.current?.focus();
  }, [result]);

  async function submit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (loading) return;
    const userId = new FormData(event.currentTarget).get("userId");
    const name = formRef.current?.querySelector<HTMLElement>("[data-person-name]")?.textContent ?? "";
    if (typeof userId !== "string" || userId === "") {
      setError(t.errors.invalidInput);
      return;
    }
    setLoading(true);
    setError(null);
    const answer = await viewUserPermissionsAction({ userId });
    setLoading(false);
    if (!answer.success) {
      setResult(null);
      setError(answer.error);
      return;
    }
    setResult({ name, rows: answer.data });
  }

  return (
    <div className="space-y-section">
      <form ref={formRef} onSubmit={submit} data-glass-card className="rounded-xl border border-line bg-surface px-4 py-card-sm md:px-card" aria-busy={loading || undefined}>
        <div className="flex flex-wrap items-end gap-3">
          <div className="min-w-0 flex-1 basis-64">
            <span className="text-sm font-medium text-fg">{t.person}</span>
            <PersonSearch name="userId" label={t.person} includeSelf />
          </div>
          <Button type="submit" loading={loading}>
            {t.show}
          </Button>
        </div>
        {error && (
          <p role="alert" className="mt-4 rounded-lg border border-danger-line bg-danger-subtle px-4 py-2 text-sm text-danger-fg">
            {error}
          </p>
        )}
      </form>

      {result && (
        <section aria-labelledby="user-permissions-results" data-glass-card className="rounded-xl border border-line bg-surface">
          <div className="border-b border-line px-card py-4">
            <h2 id="user-permissions-results" ref={resultsRef} tabIndex={-1} className="text-lg font-semibold text-fg focus:outline-none">
              {t.resultsHeading(result.name)}
            </h2>
            <p className="text-sm text-fg-muted">{t.count(result.rows.length)}</p>
          </div>
          <Table
            caption={t.resultsHeading(result.name)}
            columns={COLUMNS}
            rows={result.rows}
            rowKey={(r) => `${r.permissionKey}:${r.action}:${r.fieldKey ?? ""}:${r.roleId}:${r.groupId}:${r.population}:${r.targetGroupName ?? ""}`}
            empty={t.none}
          />
        </section>
      )}
    </div>
  );
}
