"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useState, type FormEvent } from "react";
import { messages } from "@/lib/i18n/es-MX";
import { Button } from "@/components/ui/button";
import { BADGE_TONES } from "@/components/ui/badge";
import { Dialog } from "@/components/ui/dialog";
import { InputField, SelectField } from "@/components/ui/field";
import { LoadError } from "@/components/ui/load-error";
import { Table, type Column } from "@/components/ui/table";
import { useToast } from "@/components/ui/toast";
import type { PicklistSummary } from "@/lib/picklists/admin-view";
import type { PicklistStatus } from "@/lib/picklists/model";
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
  const [creating, setCreating] = useState(false);

  if (loadError) return <LoadError message={loadError} />;

  const rows = filter === "all" ? picklists : picklists.filter((pl) => pl.status === filter);
  const columns: Column<PicklistSummary>[] = [
    {
      key: "name",
      header: p.columns.name,
      className: "px-6 py-4 font-medium text-fg",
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
    <div className="space-y-6">
      {!canEdit && <p className="rounded-lg border border-line bg-surface px-4 py-2 text-sm text-fg-muted">{p.viewOnly}</p>}
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div className="w-full max-w-xs">
          <SelectField label={p.filterLabel} value={filter} onChange={(e) => setFilter(e.target.value as Filter)}>
            <option value="all">{p.filterAll}</option>
            <option value="active">{p.statuses.active}</option>
            <option value="inactive">{p.statuses.inactive}</option>
          </SelectField>
        </div>
        {canEdit && <Button onClick={() => setCreating(true)}>{p.create}</Button>}
      </div>
      <section className="rounded-xl border border-line bg-surface">
        <Table caption={p.listLabel} columns={columns} rows={rows} rowKey={(pl) => pl.id} empty={p.empty} />
      </section>
      <CreatePicklistDialog open={creating} onClose={() => setCreating(false)} parents={picklists.filter((pl) => pl.status === "active")} />
    </div>
  );
}

function CreatePicklistDialog({ open, onClose, parents }: { open: boolean; onClose: () => void; parents: PicklistSummary[] }) {
  const f = p.form;
  const router = useRouter();
  const toast = useToast();
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (open) setError(null);
  }, [open]);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (saving) return;
    const data = new FormData(event.currentTarget);
    const labelEs = String(data.get("labelEs") ?? "");
    setSaving(true);
    setError(null);
    try {
      const result = await createPicklistAction({
        code: String(data.get("code") ?? ""),
        labels: { "es-MX": labelEs, "en-US": String(data.get("labelEn") ?? "") },
        parentPicklistId: String(data.get("parent") ?? "") || null,
      });
      if (!result.success) {
        setError(result.error);
        return;
      }
      toast.success(p.created(labelEs.trim()));
      router.push(`/admin-center/picklists/${result.data.code}`);
    } catch {
      setError(p.errors.saveError);
    } finally {
      setSaving(false);
    }
  }

  return (
    <Dialog open={open} onClose={onClose} title={p.create} busy={saving}>
      <form onSubmit={submit} className="space-y-5" noValidate>
        <InputField name="code" label={f.code} hint={f.codeHint} required autoComplete="off" spellCheck={false} />
        <InputField name="labelEs" label={f.labelEs} required maxLength={200} />
        <InputField name="labelEn" label={f.labelEn} maxLength={200} />
        <SelectField name="parent" label={f.parent} hint={f.parentHint} defaultValue="">
          <option value="">{f.parentNone}</option>
          {parents.map((pl) => (
            <option key={pl.id} value={pl.id}>
              {pl.name}
            </option>
          ))}
        </SelectField>
        {error && (
          <p role="alert" className="rounded-lg border border-danger-line bg-danger-subtle px-4 py-2 text-sm text-danger-fg">
            {error}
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
