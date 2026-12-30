"use server";

import { createClient } from "@/lib/supabase/server";
import { getClaims } from "@/lib/supabase/claims";
import { can } from "@/lib/authz/can";
import { isModuleEnabled } from "@/lib/tenant/module-enabled";
import { safeError } from "@/lib/errors/safe-error";
import { limitWrite } from "@/lib/rate-limit";
import { currentUserOrError } from "@/lib/auth/current-user";
import { CreateGoalSchema, SendFeedbackSchema, formFields } from "@/lib/validations/performance";
import { getTenantTimeZone } from "@/lib/tenant/get-tenant-time-zone";
import { messages } from "@/lib/i18n/es-MX";
import { FEEDBACK_COLUMNS, GOAL_COLUMNS, feedbackRow, goalRow, type FeedbackRow, type GoalRow } from "@/lib/performance/rows";

// D59 (PR 7): no action here revalidates a path. A revalidation makes Next
// render the page again in the action's response, and its router now and then
// left a segment without data and waited forever. Each action reads back what
// it wrote and answers with that row, and the dashboard adds it to its own
// state; a read back that fails never makes the saved write an error.
type Supabase = Awaited<ReturnType<typeof createClient>>;

/** A refused or failed action: the message to show (safeError's with its request id where it failed). */
type ActionError = { error: string };
/** A saved goal: the row read back, or, when that read failed, why (the goal itself is saved). */
export type GoalSaved = { success: true; goal: GoalRow | null; viewError: string | null };
/** A sent feedback, the same. */
export type FeedbackSaved = { success: true; feedback: FeedbackRow | null; viewError: string | null };

async function savedGoal(supabase: Supabase, id: string): Promise<{ goal: GoalRow | null; viewError: string | null }> {
  const stale = messages.performance.viewStale;
  try {
    const { data, error } = await supabase.from("performance_goals").select(GOAL_COLUMNS).eq("id", id).maybeSingle();
    if (error || !data) return { goal: null, viewError: await safeError("performance.saved_goal", error ?? new Error("not readable after the write"), stale) };
    return { goal: goalRow(data), viewError: null };
  } catch (error) {
    return { goal: null, viewError: await safeError("performance.saved_goal", error, stale) };
  }
}

async function savedFeedback(
  supabase: Supabase,
  id: string,
  viewerId: string,
  tenantId: string,
): Promise<{ feedback: FeedbackRow | null; viewError: string | null }> {
  const stale = messages.performance.viewStale;
  try {
    const { data, error } = await supabase.from("continuous_feedbacks").select(FEEDBACK_COLUMNS).eq("id", id).maybeSingle();
    if (error || !data) return { feedback: null, viewError: await safeError("performance.saved_feedback", error ?? new Error("not readable after the write"), stale) };
    const { timeZone } = await getTenantTimeZone(tenantId);
    return { feedback: feedbackRow(data, viewerId, timeZone), viewError: null };
  } catch (error) {
    return { feedback: null, viewError: await safeError("performance.saved_feedback", error, stale) };
  }
}

export async function createGoal(formData: FormData): Promise<ActionError | GoalSaved> {
  const limited = await limitWrite();
  if (limited) return { error: limited };

  const parsed = CreateGoalSchema.safeParse(formFields(formData));
  if (!parsed.success) return { error: parsed.error.issues[0].message };

  const claims = await getClaims();
  if (!claims?.tenantId) return { error: "No autenticado" };

  const supabase = await createClient();
  // D45: a failed read of the employee row returns its safe error, not "not found".
  const { user: bizUser, error: userError } = await currentUserOrError();
  if (userError) return { error: userError };
  if (!bizUser) return { error: "Usuario no encontrado" };

  if (!(await isModuleEnabled(claims.tenantId, "pmgm"))) return { error: messages.common.moduleInactive };

  const { allowed } = await can(bizUser.id, "pmgm.view_own_goals", "edit");
  if (!allowed) return { error: "Sin permiso para crear objetivos" };

  const goal = parsed.data;

  const { data: inserted, error } = await supabase.from("performance_goals").insert({
    tenant_id: claims.tenantId,
    user_id: bizUser.id,
    title: goal.title,
    description: goal.description,
    metric: goal.metric,
    target_value: goal.target_value,
    weight: goal.weight,
    status: "NOT_STARTED",
    due_date: goal.due_date,
    progress_percentage: 0,
    period_start: goal.period_start,
    period_end: goal.period_end,
  }).select("id").single();

  if (error) return { error: await safeError("performance.createGoal", error) };

  return { success: true, ...(await savedGoal(supabase, inserted.id as string)) };
}

export async function sendFeedback(formData: FormData): Promise<ActionError | FeedbackSaved> {
  const limited = await limitWrite();
  if (limited) return { error: limited };

  const parsed = SendFeedbackSchema.safeParse(formFields(formData));
  if (!parsed.success) return { error: parsed.error.issues[0].message };

  const claims = await getClaims();
  if (!claims?.tenantId) return { error: "No autenticado" };

  const supabase = await createClient();
  // D45: a failed read of the employee row returns its safe error, not "not found".
  const { user: bizUser, error: userError } = await currentUserOrError();
  if (userError) return { error: userError };
  if (!bizUser) return { error: "Usuario no encontrado" };

  if (!(await isModuleEnabled(claims.tenantId, "pmgm"))) return { error: messages.common.moduleInactive };

  const { allowed } = await can(bizUser.id, "pmgm.give_feedback", "edit");
  if (!allowed) return { error: "Sin permiso para enviar feedback" };

  const { subject_id, content, visibility, category } = parsed.data;

  const { data: inserted, error } = await supabase.from("continuous_feedbacks").insert({
    tenant_id: claims.tenantId,
    author_id: bizUser.id,
    subject_id,
    content,
    visibility,
    category,
  }).select("id").single();

  if (error) return { error: await safeError("performance.sendFeedback", error) };

  return { success: true, ...(await savedFeedback(supabase, inserted.id as string, bizUser.id, claims.tenantId)) };
}
