import "server-only";
import { formatDateOnly, formatInstant } from "@/lib/format/dates";

// Goals and feedback as the performance dashboard shows them (D42: dates
// formatted here; due_date is a calendar date, created_at a moment in the
// tenant's zone). The page reads them, and each action reads back the one it
// wrote (D59, PR 7: no action renders the page again), so both build the row
// the same way.

export const GOAL_COLUMNS =
  "id, title, description, metric, target_value, actual_value, weight, status, due_date, progress_percentage, period_start, period_end";

export const FEEDBACK_COLUMNS =
  "id, author_id, subject_id, content, visibility, category, created_at, author:users!continuous_feedbacks_author_id_fkey(first_name, last_name), subject:users!continuous_feedbacks_subject_id_fkey(first_name, last_name)";

export interface GoalRow {
  id: string;
  title: string;
  description: string | null;
  metric: string | null;
  target_value: number | null;
  actual_value: number | null;
  weight: number | null;
  status: string;
  dueLabel: string | null;
  progress_percentage: number;
  period_start: string;
  period_end: string;
}

type Name = { first_name: string; last_name: string };

export interface FeedbackRow {
  id: string;
  content: string;
  visibility: string;
  category: string;
  createdLabel: string;
  author: Name | null;
  subject: Name | null;
  is_author: boolean;
}

export function goalRow(g: Record<string, unknown>): GoalRow {
  return {
    id: g.id as string,
    title: g.title as string,
    description: g.description as string | null,
    metric: g.metric as string | null,
    target_value: g.target_value as number | null,
    actual_value: g.actual_value as number | null,
    weight: g.weight as number | null,
    status: g.status as string,
    dueLabel: g.due_date ? formatDateOnly(g.due_date as string) : null,
    progress_percentage: (g.progress_percentage as number) ?? 0,
    period_start: g.period_start as string,
    period_end: g.period_end as string,
  };
}

/** One row read with FEEDBACK_COLUMNS, as the person `viewerId` sees it. */
export function feedbackRow(f: Record<string, unknown>, viewerId: string, timeZone: string): FeedbackRow {
  const one = (value: unknown) => ((Array.isArray(value) ? value[0] : value) ?? null) as Name | null;
  return {
    id: f.id as string,
    content: f.content as string,
    visibility: f.visibility as string,
    category: f.category as string,
    createdLabel: formatInstant(f.created_at as string, timeZone),
    author: one(f.author),
    subject: one(f.subject),
    is_author: f.author_id === viewerId,
  };
}
