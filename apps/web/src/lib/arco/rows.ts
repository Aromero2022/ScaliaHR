import "server-only";
import { calendarDateIn, formatDateOnly, formatInstant } from "@/lib/format/dates";

// An ARCO request as the panel shows it (D42: dates and "overdue" computed
// here, in the tenant's zone; the client never formats a date). The page reads
// a page of them, and each action reads its own one back (D59, PR 7: no action
// renders the page again), so both build the row the same way.

/** The columns of a row, with the requester's and the subject's names. */
export const ARCO_COLUMNS =
  "*, requester:users!arco_requests_requester_id_fkey(first_name, last_name), subject:users!arco_requests_subject_id_fkey(first_name, last_name, email)";

export type ArcoRow = {
  id: string;
  requestType: string;
  status: string;
  description: string;
  resolutionNotes: string | null;
  exportHash: string | null;
  dueLabel: string;
  completedLabel: string | null;
  createdLabel: string;
  isOverdue: boolean;
  requesterName: string;
  subjectName: string;
  subjectEmail: string;
  subjectId: string;
};

/** One row of arco_requests read with ARCO_COLUMNS, as the panel shows it. A request is overdue once its due date has passed in the tenant's zone. */
export function arcoRow(r: Record<string, unknown>, timeZone: string, today: string = calendarDateIn(timeZone)): ArcoRow {
  const req = r.requester as { first_name: string; last_name: string } | null;
  const sub = r.subject as { first_name: string; last_name: string; email: string } | null;
  return {
    id: r.id as string,
    requestType: r.request_type as string,
    status: r.status as string,
    description: r.description as string,
    resolutionNotes: r.resolution_notes as string | null,
    exportHash: r.export_hash as string | null,
    dueLabel: formatDateOnly(r.due_date as string),
    completedLabel: r.completed_at ? formatInstant(r.completed_at as string, timeZone, { withTime: false }) : null,
    createdLabel: formatInstant(r.created_at as string, timeZone, { withTime: false }),
    isOverdue: (r.status === "pending" || r.status === "in_progress") && (r.due_date as string) < today,
    requesterName: req ? `${req.first_name} ${req.last_name}` : "—",
    subjectName: sub ? `${sub.first_name} ${sub.last_name}` : "—",
    subjectEmail: sub?.email ?? "—",
    subjectId: r.subject_id as string,
  };
}
