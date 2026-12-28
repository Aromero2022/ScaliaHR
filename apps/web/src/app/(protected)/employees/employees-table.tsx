"use client";

import Link from "next/link";
import { messages } from "@/lib/i18n/es-MX";
import { Table } from "@/components/ui/table";
import { Badge } from "@/components/ui/badge";
import { ForwardIcon } from "@/components/ui/icons";

const t = messages.employees;

/** A row as the list shows it: only what its cells display. */
export interface EmployeeListRow {
  id: string;
  firstName: string;
  lastName: string;
  email: string;
  employeeId: string | null;
  status: string;
  /** The current job title, else the position's title. */
  job: string | null;
  department: string | null;
  /** The person may open this profile (D14); without it the row has no link. */
  canView: boolean;
}

function initials(first: string, last: string): string {
  return `${first.charAt(0)}${last.charAt(0)}`.toUpperCase();
}

/**
 * The employee list (D43). A client component so that the page's payload
 * carries each row's data once, not the markup of its cells: rendered by the
 * server page, every row's element tree travelled in the HTML and again in the
 * inline RSC payload (D60). The HTML it renders is the same.
 */
export function EmployeesTable({ rows, empty }: { rows: EmployeeListRow[]; empty: string }) {
  return (
    <Table
      caption={t.heading}
      rows={rows}
      rowKey={(emp) => emp.id}
      empty={empty}
      columns={[
        {
          key: "employee",
          header: t.columns.employee,
          className: "px-card py-row",
          cell: (emp) => (
            <div className="flex items-center gap-3">
              <div aria-hidden="true" className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-accent-subtle text-xs font-semibold text-accent-fg">
                {initials(emp.firstName, emp.lastName)}
              </div>
              <div className="min-w-0">
                <p className="font-medium text-fg">
                  {emp.firstName} {emp.lastName}
                </p>
                {/* D59 (PR 7): anywhere, not break-word: a table cell sizes to the longest unbroken word, so an
                    address without breaks made the table wider than its box at 768 px (table.spec.ts). */}
                <p className="text-xs text-fg-subtle wrap-anywhere">{emp.email}</p>
              </div>
            </div>
          ),
        },
        { key: "job", header: t.columns.jobTitle, cell: (emp) => emp.job ?? messages.common.empty },
        { key: "department", header: t.columns.department, cell: (emp) => emp.department ?? messages.common.empty },
        {
          key: "number",
          header: t.columns.employeeNumber,
          className: "px-card py-row font-mono text-xs text-fg-muted",
          cell: (emp) => emp.employeeId ?? messages.common.empty,
        },
        { key: "status", header: t.columns.status, className: "px-card py-row", cell: (emp) => <Badge enumName="EmployeeStatus" value={emp.status} /> },
        {
          key: "profile",
          header: t.columns.actions,
          action: true,
          className: "px-card py-row text-right",
          cell: (emp) =>
            emp.canView ? (
              <Link href={`/employees/${emp.id}`} className="inline-flex min-h-11 items-center text-sm font-medium text-accent-fg transition hover:text-fg">
                {t.viewProfile}
                <span className="sr-only">{t.ofEmployee(`${emp.firstName} ${emp.lastName}`)}</span>
                <ForwardIcon className="ml-1 h-3.5 w-3.5" />
              </Link>
            ) : null,
        },
      ]}
    />
  );
}
