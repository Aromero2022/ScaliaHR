"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { messages } from "@/lib/i18n/es-MX";
import { Button } from "@/components/ui/button";
import { BADGE_TONES } from "@/components/ui/badge";
import { InputField, SelectField } from "@/components/ui/field";
import { Table, type Column } from "@/components/ui/table";
import { useToast } from "@/components/ui/toast";
import { fullReload } from "@/lib/navigation/full-reload";
import { mdfObjectName } from "@/lib/mdf/labels";
import type { MdfObjectCode } from "@/lib/mdf/registry";
import type { MdfRecordSummary } from "@/lib/mdf/admin-view";
import { RecordDialog, type MdfFormOptions } from "@/components/mdf-form";

// D66 (Phase 11, PR 5b): one object's records in «Gestionar datos», with a
// search by code or name and a filter by status. «Crear» opens the record's
// Dialog (D43); a new record opens its own page (navigation, not
// revalidation, rule of PR 103). Names are plain text: React renders them as
// text, never as HTML.

const m = messages.mdf;
const l = m.list;

type Filter = "all" | "current" | "active" | "inactive";

interface Props {
  object: MdfObjectCode;
  records: MdfRecordSummary[];
  /** Ids of the records something current uses (D66); null when they could not be read. */
  inUseIds: string[] | null;
  /** May write: the object's key from the registry (edit) and an AAL2 session. */
  canEdit: boolean;
  options: MdfFormOptions;
  today: string;
}

export const recordHref = (object: MdfObjectCode, id: string) => `/admin-center/manage-data/${object}/${id}`;

function matches(record: MdfRecordSummary, filter: Filter, search: string): boolean {
  if (filter === "current" && !record.current) return false;
  if ((filter === "active" || filter === "inactive") && record.status !== filter) return false;
  if (!search) return true;
  const needle = search.toLocaleLowerCase("es-MX");
  return [record.code, record.labels["es-MX"], record.labels["en-US"] ?? ""].some((s) => s.toLocaleLowerCase("es-MX").includes(needle));
}

export function MdfStatusBadges({ record, inUse }: { record: MdfRecordSummary; inUse: boolean }) {
  return (
    <span className="inline-flex flex-wrap items-center gap-2">
      <span className={`inline-block rounded-full px-2.5 py-0.5 text-xs font-medium ${BADGE_TONES[record.status === "active" ? "success" : "neutral"].className}`}>
        {m.statuses[record.status]}
      </span>
      {record.status === "active" && !record.current && (
        <span className={`inline-block rounded-full px-2.5 py-0.5 text-xs font-medium ${BADGE_TONES.warning.className}`}>{m.notCurrentBadge}</span>
      )}
      {inUse && <span className={`inline-block rounded-full px-2.5 py-0.5 text-xs font-medium ${BADGE_TONES.info.className}`}>{m.inUseBadge}</span>}
      {record.noEvent && (
        <span className={`inline-block rounded-full px-2.5 py-0.5 text-xs font-medium ${BADGE_TONES.warning.className}`}>{m.noEventBadge}</span>
      )}
    </span>
  );
}

export default function MdfList({ object, records, inUseIds, canEdit, options, today }: Props) {
  const [filter, setFilter] = useState<Filter>("all");
  const [search, setSearch] = useState("");
  // Said once the search or the filter changed, not on load (WCAG 4.1.3): how many records the table now shows.
  const [announced, setAnnounced] = useState("");
  const [creating, setCreating] = useState(false);
  const focusCreate = useRef(false);
  const router = useRouter();
  const toast = useToast();
  const name = mdfObjectName(object);

  // A cancelled Dialog gives the focus back to «Crear» itself (D65, «Value toggle focus»).
  useEffect(() => {
    if (creating || !focusCreate.current) return;
    focusCreate.current = false;
    document.getElementById("mdf-create")?.focus();
  }, [creating]);

  const rows = records.filter((r) => matches(r, filter, search.trim()));
  const announce = (nextFilter: Filter, nextSearch: string) =>
    setAnnounced(l.listCount(records.filter((r) => matches(r, nextFilter, nextSearch.trim())).length));

  const columns: Column<MdfRecordSummary>[] = [
    {
      key: "name",
      header: l.columns.name,
      className: "px-6 py-4 font-medium text-fg",
      cell: (r) => (
        <Link
          href={recordHref(object, r.id)}
          aria-label={l.openRecord(r.labels["es-MX"])}
          className="inline-flex min-h-11 items-center text-accent-fg underline-offset-4 hover:underline"
        >
          {r.labels["es-MX"]}
        </Link>
      ),
    },
    { key: "code", header: l.columns.code, cell: (r) => <code className="font-mono text-xs">{r.code}</code> },
    { key: "status", header: l.columns.status, cell: (r) => <MdfStatusBadges record={r} inUse={inUseIds?.includes(r.id) ?? false} /> },
    { key: "validity", header: l.columns.validity, cell: (r) => m.validity(r.effectiveStart, r.effectiveEnd ?? m.openEnded) },
  ];

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div className="flex w-full flex-wrap gap-4 md:w-auto">
          <div className="w-full max-w-xs">
            <InputField
              type="search"
              label={l.search}
              value={search}
              autoComplete="off"
              spellCheck={false}
              onChange={(e) => {
                setSearch(e.target.value);
                announce(filter, e.target.value);
              }}
            />
          </div>
          <div className="w-full max-w-xs">
            <SelectField
              label={l.filterLabel}
              value={filter}
              onChange={(e) => {
                const next = e.target.value as Filter;
                setFilter(next);
                announce(next, search);
              }}
            >
              <option value="all">{l.filterAll}</option>
              <option value="current">{l.filterCurrent}</option>
              <option value="active">{m.statuses.active}</option>
              <option value="inactive">{m.statuses.inactive}</option>
            </SelectField>
          </div>
        </div>
        {canEdit && (
          <Button id="mdf-create" onClick={() => setCreating(true)}>
            {l.create(name.one)}
          </Button>
        )}
      </div>
      <p role="status" className="sr-only">
        {announced}
      </p>
      <section className="rounded-xl border border-line bg-surface">
        <Table caption={name.many} columns={columns} rows={rows} rowKey={(r) => r.id} empty={l.empty} />
      </section>
      {canEdit && (
        <RecordDialog
          open={creating}
          object={object}
          record={null}
          options={options}
          today={today}
          onClose={() => {
            // The native close event calls this again once the Dialog closed: only the first call counts.
            if (!creating) return;
            focusCreate.current = true;
            setCreating(false);
          }}
          onSaved={(result, label) => {
            const created = result.data.record;
            // The Dialog stays busy until the new page replaces this one: a second submit is not possible.
            if (created) {
              toast.success(m.created(label));
              router.push(recordHref(object, created.id));
            } else fullReload(m.created(label));
          }}
          onLost={() => undefined}
          holdAfterSave
        />
      )}
    </div>
  );
}
