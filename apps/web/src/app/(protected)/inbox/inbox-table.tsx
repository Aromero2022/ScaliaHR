"use client";

import Link from "next/link";
import { useState } from "react";
import { messages } from "@/lib/i18n/es-MX";
import { Table } from "@/components/ui/table";
import { Badge } from "@/components/ui/badge";
import { ForwardIcon } from "@/components/ui/icons";
import { useRequestActed } from "@/components/workflows/request-acted";
import type { WorkflowRequestStatus } from "@/lib/workflows/engine";
import type { InboxRole } from "@/lib/workflows/inbox";

const t = messages.inbox;

/** A row as the list shows it: texts only, its moment already in the tenant's zone (D42). */
export interface InboxListRow {
  id: string;
  title: string;
  subjectName: string;
  status: WorkflowRequestStatus;
  role: InboxRole;
  updatedLabel: string;
}

const OPEN: readonly WorkflowRequestStatus[] = ["pending", "sent_back"];

/**
 * D59 (PR 7): «Mis pendientes» as a table that takes the actions done from ⌘K
 * on this page into its own rows (no action renders the page again, see
 * actOnRequest): a request that no longer waits on the person, or is no longer
 * open, leaves the list; one that still does shows its new status, role and
 * moment. A new payload from the server (the page opened again) starts afresh.
 */
export function InboxTable({ rows: initial, caption, empty }: { rows: InboxListRow[]; caption: string; empty: string }) {
  const [rows, setRows] = useState(initial);
  const [base, setBase] = useState(initial);
  if (initial !== base) {
    setBase(initial);
    setRows(initial);
  }

  useRequestActed(({ requestId, status, readBack }) => {
    setRows((before) => {
      if (!before.some((row) => row.id === requestId)) return before;
      return before.flatMap((row) => {
        if (row.id !== requestId) return [row];
        // RLS no longer shows it to the person: nothing of it is theirs any more.
        if (readBack.view === "hidden") return [];
        // Not read back: the engine's status decides whether it is still open; its role is not guessed.
        if (readBack.view === "failed") return OPEN.includes(status) ? [{ ...row, status }] : [];
        const { request } = readBack;
        if (!OPEN.includes(request.status) || request.role === null) return [];
        return [{ ...row, status: request.status, role: request.role, updatedLabel: request.updatedLabel }];
      });
    });
  });

  return (
    <Table
      caption={caption}
      rows={rows}
      rowKey={(row) => row.id}
      empty={empty}
      columns={[
        {
          key: "request",
          header: t.columns.request,
          className: "px-card py-row",
          cell: (row) => (
            <div className="min-w-0">
              <p className="font-medium text-fg">{row.title}</p>
              <p className="break-words text-xs text-fg-subtle">{t.about(row.subjectName)}</p>
            </div>
          ),
        },
        { key: "role", header: t.columns.role, className: "px-card py-row text-fg-muted", cell: (row) => t.roles[row.role] },
        { key: "status", header: t.columns.status, className: "px-card py-row", cell: (row) => <Badge enumName="workflow_request_status" value={row.status} /> },
        { key: "updated", header: t.columns.updated, className: "px-card py-row text-fg-muted", cell: (row) => row.updatedLabel },
        {
          key: "open",
          header: t.columns.actions,
          action: true,
          className: "px-card py-row text-right",
          cell: (row) => (
            <Link
              href={`/inbox/${row.id}`}
              aria-label={t.actionOn(t.open, row.title, row.subjectName)}
              className="inline-flex min-h-11 items-center text-sm font-medium text-accent-fg transition hover:text-fg"
            >
              {t.open}
              <ForwardIcon className="ml-1 h-3.5 w-3.5" />
            </Link>
          ),
        },
      ]}
    />
  );
}
