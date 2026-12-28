"use client";

import Link from "next/link";
import { useEffect, useRef, useState, type FormEvent } from "react";
import { messages } from "@/lib/i18n/es-MX";
import { Button } from "@/components/ui/button";
import { BADGE_TONES } from "@/components/ui/badge";
import { Dialog } from "@/components/ui/dialog";
import { InputField, SelectField } from "@/components/ui/field";
import { LoadError } from "@/components/ui/load-error";
import { Table, type Column } from "@/components/ui/table";
import { fullNavigate } from "@/lib/navigation/full-reload";
import type { PicklistSummary } from "@/lib/picklists/admin-view";
import type { PicklistField, PicklistStatus } from "@/lib/picklists/model";
import { createPicklistAction } from "@/app/(protected)/admin-center/picklists/actions";

// D65 (Phase 11, PR 4a): the list of the tenant's picklists, the system's and
// the customer's, with a filter by status. «Crear picklist» opens the Dialog
// of D43; a new picklist opens its own page (navigation, not revalidation).
// Names are plain text: React renders them as text, never as HTML.

const p = messages.picklistsPage;

type Filter = "all" | PicklistStatus;

interface Props {
  picklists: PicklistSummary[];
  /** D45: the request id message when the list could not be read. */
  loadError: string | null;
  /** admin.manage_picklists (edit): without it the list is read-only. */
  canEdit: boolean;
}

export default function PicklistList({ picklists, loadError, canEdit }: Props) {
  const [filter, setFilter] = useState<Filter>("all");
  // Said once the filter changed, not on load (WCAG 4.1.3): how many picklists the table now shows.
  const [announced, setAnnounced] = useState("");
  const [creating, setCreating] = useState(false);
  // D65, «Value toggle focus»: a cancelled Dialog gives the focus back to «Crear picklist» itself, as the
  // detail page does, not trusting the native dialog to restore it.
  const focusCreate = useRef(false);
  useEffect(() => {
    if (creating || !focusCreate.current) return;
    focusCreate.current = false;
    document.getElementById("picklist-create")?.focus();
  }, [creating]);

  if (loadError) return <LoadError message={loadError} />;

  const rows = filter === "all" ? picklists : picklists.filter((pl) => pl.status === filter);
  const columns: Column<PicklistSummary>[] = [
    {
      key: "name",
      header: p.columns.name,
      className: "px-card py-row font-medium text-fg",
      cell: (pl) => (
        <Link
          href={`/admin-center/picklists/${pl.code}`}
          aria-label={p.open(pl.name)}
          className="inline-flex min-h-11 items-center text-accent-fg underline-offset-4 hover:underline"
        >
          {pl.name}
        </Link>
      ),
    },
    { key: "code", header: p.columns.code, cell: (pl) => <code className="font-mono text-xs">{pl.code}</code> },
    { key: "kind", header: p.columns.kind, cell: (pl) => (pl.isSystem ? p.kinds.system : p.kinds.customer) },
    {
      key: "status",
      header: p.columns.status,
      cell: (pl) => (
        <span className={`inline-block rounded-full px-2.5 py-0.5 text-xs font-medium ${BADGE_TONES[pl.status === "active" ? "success" : "neutral"].className}`}>
          {p.statuses[pl.status]}
        </span>
      ),
    },
    { key: "parent", header: p.columns.parent, cell: (pl) => pl.parentName ?? p.noParent },
    { key: "values", header: p.columns.values, cell: (pl) => p.valuesCount(pl.valueCount) },
  ];

  return (
    <div className="space-y-section">
      {!canEdit && <p data-glass-card className="rounded-lg border border-line bg-surface px-4 py-2 text-sm text-fg-muted">{p.viewOnly}</p>}
      <div data-glass-strip className="flex flex-wrap items-end justify-between gap-4">
        <div className="w-full max-w-xs">
          <SelectField
            label={p.filterLabel}
            value={filter}
            onChange={(e) => {
              const next = e.target.value as Filter;
              setFilter(next);
              setAnnounced(p.listCount(next === "all" ? picklists.length : picklists.filter((pl) => pl.status === next).length));
            }}
          >
            <option value="all">{p.filterAll}</option>
            <option value="active">{p.statuses.active}</option>
            <option value="inactive">{p.statuses.inactive}</option>
          </SelectField>
        </div>
        {canEdit && (
          <Button id="picklist-create" onClick={() => setCreating(true)}>
            {p.create}
          </Button>
        )}
      </div>
      <p role="status" className="sr-only">
        {announced}
      </p>
      <section data-glass-card className="rounded-xl border border-line bg-surface">
        <Table caption={p.listLabel} columns={columns} rows={rows} rowKey={(pl) => pl.id} empty={p.empty} />
      </section>
      <CreatePicklistDialog
        open={creating}
        onClose={() => {
          // The native close event calls this again once the Dialog closed: only the first call counts.
          if (!creating) return;
          focusCreate.current = true;
          setCreating(false);
        }}
        parents={picklists.filter((pl) => pl.status === "active")}
      />
    </div>
  );
}

function CreatePicklistDialog({ open, onClose, parents }: { open: boolean; onClose: () => void; parents: PicklistSummary[] }) {
  const f = p.form;
  const [failure, setFailure] = useState<{ error: string; field?: PicklistField } | null>(null);
  const [saving, setSaving] = useState(false);
  const formRef = useRef<HTMLFormElement>(null);

  useEffect(() => {
    if (open) setFailure(null);
  }, [open]);
  // A refusal: the focus goes to its field, or to the message (WCAG 3.3.1).
  useEffect(() => {
    if (!failure || saving) return;
    const form = formRef.current;
    const field = failure.field ? form?.querySelector<HTMLElement>(`[name="${failure.field}"]`) : null;
    (field ?? form?.querySelector<HTMLElement>("[data-form-error]"))?.focus();
  }, [failure, saving]);
  const fieldError = (field: PicklistField) => (failure?.field === field ? failure.error : undefined);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (saving) return;
    const data = new FormData(event.currentTarget);
    const labelEs = String(data.get("labelEs") ?? "");
    setSaving(true);
    setFailure(null);
    let result: Awaited<ReturnType<typeof createPicklistAction>>;
    try {
      result = await createPicklistAction({
        code: String(data.get("code") ?? ""),
        labels: { "es-MX": labelEs, "en-US": String(data.get("labelEn") ?? "") },
        parentPicklistId: String(data.get("parentPicklistId") ?? "") || null,
      });
    } catch {
      // No answer: the picklist may exist already; reloading the list says.
      setFailure({ error: p.errors.viewStale });
      setSaving(false);
      return;
    }
    if (!result.success) {
      setFailure(result.field ? { error: result.error, field: result.field } : { error: result.error });
      setSaving(false);
      return;
    }
    // D70: the picklist's page says it was created, once it has loaded. The Dialog stays busy until that page
    // replaces this one: a second submit is not possible.
    fullNavigate(`/admin-center/picklists/${result.data.code}`, p.created(labelEs.trim()));
  }

  return (
    <Dialog open={open} onClose={onClose} title={p.create} busy={saving}>
      <form ref={formRef} onSubmit={submit} className="space-y-5" noValidate>
        <InputField name="code" label={f.code} hint={f.codeHint} required autoComplete="off" spellCheck={false} error={fieldError("code")} />
        <InputField name="labelEs" label={f.labelEs} required maxLength={200} error={fieldError("labelEs")} />
        <InputField name="labelEn" label={f.labelEn} lang="en-US" maxLength={200} error={fieldError("labelEn")} />
        <SelectField name="parentPicklistId" label={f.parent} hint={f.parentHint} defaultValue="" error={fieldError("parentPicklistId")}>
          <option value="">{f.parentNone}</option>
          {parents.map((pl) => (
            <option key={pl.id} value={pl.id}>
              {pl.name}
            </option>
          ))}
        </SelectField>
        {failure && !failure.field && (
          <p data-form-error tabIndex={-1} role="alert" className="rounded-lg border border-danger-line bg-danger-subtle px-4 py-2 text-sm text-danger-fg">
            {failure.error}
          </p>
        )}
        <div className="flex flex-wrap gap-3 pt-1">
          <Button type="submit" className="flex-1" loading={saving}>
            {f.createSubmit}
          </Button>
          <Button variant="secondary" onClick={onClose} disabled={saving}>
            {messages.common.cancel}
          </Button>
        </div>
      </form>
    </Dialog>
  );
}
