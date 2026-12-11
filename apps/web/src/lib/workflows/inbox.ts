// D59 (PR 3): the reads of the inbox «Mis pendientes». Every query goes
// through the session's Supabase client, so RLS decides what each person reads
// (20261130030000_d59_workflow_inbox_reads.sql): the requests they started or
// were assigned to, the log except for CC, and their assignments. Rows are
// validated with zod; a row, a name or a workflow that should be there and is
// not is a failed read (D45), never an empty value. Nothing here writes; the
// actions go through the engine (engine.ts).
import "server-only";
import { z } from "zod";
import { createClient } from "@/lib/supabase/server";
import { formatInstant } from "@/lib/format/dates";
import type { WorkflowAction, WorkflowRequestStatus } from "./engine";
import type { TypedTakeActionItem } from "./take-action";
import { isEcTable, loadPendingChange, type PendingChangeView } from "@/lib/ec/pending-change";

export type InboxRole = "approver" | "contributor" | "cc" | "initiator";
export type InboxActionName = WorkflowAction;

/** A failed read, with the event safeError() logs it under (D45). */
export type ReadFailure = { event: string; error: unknown };
export type Read<T> = { data: T; failure: null } | { data: null; failure: ReadFailure };

/** The most a list reads; past it the page says it shows the most recent ones. */
export const INBOX_LIMIT = 200;

export interface InboxRow {
  id: string;
  title: string;
  subjectName: string;
  status: WorkflowRequestStatus;
  role: InboxRole;
  /** The request's object type (PR 6b: the inbox's filter by type). */
  objectType: string;
  updatedAt: string;
  /** What the person may do on it now (allowedActions, the same as the detail's); the engine checks it again. */
  actions: InboxActionName[];
}

export interface Inbox {
  rows: InboxRow[];
  /** More open requests than INBOX_LIMIT: the list shows the most recent ones. */
  truncated: boolean;
}

export interface RequestLogEntry {
  id: string;
  action: z.infer<typeof ActionType>;
  actorName: string;
  delegateName: string | null;
  comment: string | null;
  createdAt: string;
}

export interface RequestDetail {
  id: string;
  title: string;
  subjectName: string;
  initiatorName: string;
  status: WorkflowRequestStatus;
  /** The role that puts it in the person's inbox now (the list's «Tu papel»), or null when nothing of it waits on them. */
  role: InboxRole | null;
  createdAt: string;
  updatedAt: string;
  /** Only CC on this request: RLS gives them no log, and the page says why. */
  ccOnly: boolean;
  log: RequestLogEntry[];
  /** What the session's user may do on it now, the primary one first; the engine checks it again. */
  actions: InboxActionName[];
  /** D66 (PR 5h): the EC change it carries, for its participants; null for any other request, or for a CC. */
  change: PendingChangeView | null;
}

/**
 * PR 7: a request as the browser shows it, its moments already as text in the
 * tenant's zone (D42), with the ISO instant kept for <time dateTime>. The
 * request's page renders it, and an action (actOnRequest) answers with it, read
 * again after the engine saved: nothing renders the page again in the
 * action's response (D59, PR 7).
 */
export interface RequestView {
  id: string;
  title: string;
  subjectName: string;
  initiatorName: string;
  status: WorkflowRequestStatus;
  role: InboxRole | null;
  startedLabel: string;
  updatedLabel: string;
  ccOnly: boolean;
  log: (RequestLogEntry & { createdLabel: string })[];
  actions: InboxActionName[];
  change: PendingChangeView | null;
}

/**
 * D59: a request read again after an action, as the person sees it now. Three
 * cases, each with its own meaning for the screens: `shown` (the request as it
 * is), `hidden` (RLS no longer shows it to them: nothing of it is theirs to see
 * any more), and `failed` (it could not be read; `viewError` is safeError's
 * message with its request id, and the action itself is saved).
 */
export type RequestReadBack =
  | { view: "shown"; request: RequestView }
  | { view: "hidden" }
  | { view: "failed"; viewError: string };

export function requestView(detail: RequestDetail, timeZone: string): RequestView {
  return {
    id: detail.id,
    title: detail.title,
    subjectName: detail.subjectName,
    initiatorName: detail.initiatorName,
    status: detail.status,
    role: detail.role,
    startedLabel: formatInstant(detail.createdAt, timeZone),
    updatedLabel: formatInstant(detail.updatedAt, timeZone),
    ccOnly: detail.ccOnly,
    log: detail.log.map((entry) => ({ ...entry, createdLabel: formatInstant(entry.createdAt, timeZone) })),
    actions: detail.actions,
    change: detail.change,
  };
}

const Status = z.enum(["pending", "sent_back", "approved", "rejected", "cancelled"]);
const Kind = z.enum(["approver", "contributor", "cc"]);
// D66 (PR 5f): "reassign", an administrator's reassignment of a stalled step, is in the history too.
const ActionType = z.enum(["submit", "approve", "reject", "send_back", "comment", "delegate", "cancel", "reassign"]);

const RequestRow = z.object({
  id: z.guid(),
  definition_id: z.guid(),
  object_type: z.string(),
  status: Status,
  current_step_position: z.number().int(),
  initiator_user_id: z.guid(),
  subject_user_id: z.guid(),
  created_at: z.string(),
  updated_at: z.string(),
});
type RequestRow = z.infer<typeof RequestRow>;
const AssignmentRow = z.object({
  request_id: z.guid(),
  kind: Kind,
  step_position: z.number().int(),
  released_at: z.string().nullable(),
});
type AssignmentRow = z.infer<typeof AssignmentRow>;
const LogRow = z.object({
  id: z.guid(),
  action: ActionType,
  actor_user_id: z.guid(),
  delegate_to_user_id: z.guid().nullable(),
  comment: z.string().nullable(),
  created_at: z.string(),
});
const NameRow = z.object({ id: z.guid(), first_name: z.string(), last_name: z.string() });
const TitleRow = z.object({ id: z.guid(), name: z.string() });

const REQUEST_COLUMNS = "id, definition_id, object_type, status, current_step_position, initiator_user_id, subject_user_id, created_at, updated_at";
const OPEN: readonly WorkflowRequestStatus[] = ["pending", "sent_back"];

type Supabase = Awaited<ReturnType<typeof createClient>>;

function parse<T>(schema: z.ZodType<T>, rows: unknown, event: string): Read<T[]> {
  const parsed = z.array(schema).safeParse(rows);
  return parsed.success ? { data: parsed.data, failure: null } : { data: null, failure: { event, error: parsed.error } };
}

/** Looks every id up; one that is missing is a failed read, not a blank (D45). */
function lookUp(map: Map<string, string>, ids: string[], event: string): Read<(id: string) => string> {
  const missing = ids.filter((id) => !map.has(id));
  if (missing.length > 0) return { data: null, failure: { event, error: new Error(`${missing.length} id(s) not readable`) } };
  return { data: (id: string) => map.get(id) as string, failure: null };
}

/** "First Last" of each person, read as RLS allows (D47: names are readable in the tenant). */
async function names(supabase: Supabase, ids: string[]): Promise<Read<(id: string) => string>> {
  const unique = [...new Set(ids)];
  if (unique.length === 0) return { data: () => "", failure: null };
  const { data, error } = await supabase.from("users").select("id, first_name, last_name").in("id", unique);
  if (error) return { data: null, failure: { event: "inbox.names", error } };
  const rows = parse(NameRow, data, "inbox.names_shape");
  if (rows.failure) return rows;
  return lookUp(new Map(rows.data.map((u) => [u.id, `${u.first_name} ${u.last_name}`])), unique, "inbox.names_missing");
}

async function titles(supabase: Supabase, definitionIds: string[]): Promise<Read<(id: string) => string>> {
  const unique = [...new Set(definitionIds)];
  if (unique.length === 0) return { data: () => "", failure: null };
  const { data, error } = await supabase.from("workflow_definitions").select("id, name").in("id", unique);
  if (error) return { data: null, failure: { event: "inbox.definitions", error } };
  const rows = parse(TitleRow, data, "inbox.definitions_shape");
  if (rows.failure) return rows;
  return lookUp(new Map(rows.data.map((d) => [d.id, d.name])), unique, "inbox.definitions_missing");
}

/** The role that puts a request in the person's inbox, or null when it waits on nothing of theirs. */
export function roleOn(request: RequestRow, userId: string, live: AssignmentRow[]): InboxRole | null {
  const onStep = live.filter((a) => a.request_id === request.id && a.step_position === request.current_step_position);
  if (request.status === "pending" && onStep.some((a) => a.kind === "approver")) return "approver";
  if (request.status === "pending" && onStep.some((a) => a.kind === "contributor")) return "contributor";
  if (request.initiator_user_id === userId) return "initiator";
  if (onStep.some((a) => a.kind === "cc")) return "cc";
  return null;
}

/**
 * What the person may do now, mirroring the engine (PR 2): an approver of the
 * current step approves, sends back, rejects and delegates a pending request;
 * the initiator resubmits one sent back and cancels an open one; the
 * initiator and the step's approvers and contributors comment while it is
 * open. Each condition stands alone, so an initiator who is also the
 * approver keeps cancel.
 */
export function allowedActions(request: RequestRow, userId: string, live: AssignmentRow[]): InboxActionName[] {
  const onStep = live.filter((a) => a.request_id === request.id && a.step_position === request.current_step_position);
  const pending = request.status === "pending";
  const open = OPEN.includes(request.status);
  const initiator = request.initiator_user_id === userId;
  const approver = pending && onStep.some((a) => a.kind === "approver");
  const contributor = pending && onStep.some((a) => a.kind === "contributor");
  const actions: InboxActionName[] = [];
  if (approver) actions.push("approve", "send_back", "reject", "delegate");
  if (initiator && request.status === "sent_back") actions.push("resubmit");
  if (open && (initiator || approver || contributor)) actions.push("comment");
  if (initiator && open) actions.push("cancel");
  return actions;
}

/**
 * The open requests that wait on the person, or that they started, most
 * recent change first. Filtered in the database (theirs as initiator, or the
 * ones with a live assignment of theirs), and at most INBOX_LIMIT of each.
 */
export async function loadInbox(userId: string): Promise<Read<Inbox>> {
  const supabase = await createClient();
  const { data: liveData, error: liveError } = await supabase
    .from("workflow_request_assignees")
    .select("request_id, kind, step_position, released_at")
    .eq("user_id", userId)
    .is("released_at", null)
    .order("created_at", { ascending: false })
    .limit(INBOX_LIMIT + 1);
  if (liveError) return { data: null, failure: { event: "inbox.assignments", error: liveError } };
  const live = parse(AssignmentRow, liveData, "inbox.assignments_shape");
  if (live.failure) return live;

  const [startedResult, assignedResult] = await Promise.all([
    supabase.from("workflow_requests").select(REQUEST_COLUMNS).eq("initiator_user_id", userId).in("status", [...OPEN])
      .order("updated_at", { ascending: false }).limit(INBOX_LIMIT + 1),
    supabase.from("workflow_requests").select(REQUEST_COLUMNS).in("id", [...new Set(live.data.map((a) => a.request_id))]).in("status", [...OPEN])
      .order("updated_at", { ascending: false }).limit(INBOX_LIMIT + 1),
  ]);
  if (startedResult.error) return { data: null, failure: { event: "inbox.started", error: startedResult.error } };
  if (assignedResult.error) return { data: null, failure: { event: "inbox.assigned", error: assignedResult.error } };
  const started = parse(RequestRow, startedResult.data, "inbox.started_shape");
  if (started.failure) return started;
  const assigned = parse(RequestRow, assignedResult.data, "inbox.assigned_shape");
  if (assigned.failure) return assigned;

  const byId = new Map([...started.data, ...assigned.data].map((r) => [r.id, r]));
  const all = [...byId.values()]
    .sort((x, y) => y.updated_at.localeCompare(x.updated_at))
    .map((request) => ({ request, role: roleOn(request, userId, live.data) }))
    .filter((row): row is { request: RequestRow; role: InboxRole } => row.role !== null);
  // Any read past its cap, or the merged list past it, means older requests are left out: the page says so.
  const truncated = [live.data, started.data, assigned.data, all].some((rows) => rows.length > INBOX_LIMIT);
  const mine = all.slice(0, INBOX_LIMIT);

  const nameOf = await names(supabase, mine.map(({ request }) => request.subject_user_id));
  if (nameOf.failure) return nameOf;
  const titleOf = await titles(supabase, mine.map(({ request }) => request.definition_id));
  if (titleOf.failure) return titleOf;

  return {
    data: {
      rows: mine.map(({ request, role }) => ({
        id: request.id,
        title: titleOf.data(request.definition_id),
        subjectName: nameOf.data(request.subject_user_id),
        status: request.status,
        role,
        objectType: request.object_type,
        updatedAt: request.updated_at,
        // live.data holds only the person's live assignments, the set loadRequest passes too (PR 5: ⌘K).
        // It is capped at INBOX_LIMIT + 1 like the other reads: past it a row can miss an action, and the engine decides.
        actions: allowedActions(request, userId, live.data),
      })),
      truncated,
    },
    failure: null,
  };
}

/** How many of each type the Home's card reads in full: the ones an open group shows and the ones that take their places. */
export const TAKE_ACTION_READ = 10;

/** One request that waits on the person's approval, with its object type, and `receivedAt` still the instant (ISO), before the tenant's zone. */
export type TakeActionRow = TypedTakeActionItem;

const ApproverRow = z.object({ request_id: z.guid(), step_position: z.number().int(), created_at: z.string() });
const StepRow = z.object({ request_id: z.guid(), step_position: z.number().int() });

/**
 * D59 (PR 6b): what waits on the person's approval, for the Home's «Tomar
 * acción» card: the requests whose current step has a live approver
 * assignment of theirs, the same test as roleOn() and allowedActions() (and
 * the engine's), on a pending request. The oldest assignment first, so past
 * INBOX_LIMIT the newest are left out, never the ones waiting longest. Any
 * workflow and object type: nothing here names one; each row carries its
 * type, `counts` has every type's full count, and only the oldest
 * TAKE_ACTION_READ of each type are read in full (the card groups them). The
 * same session client and RLS as the inbox; one read when the person has no
 * live approver assignment.
 */
export async function loadTakeAction(
  userId: string,
): Promise<Read<{ rows: TakeActionRow[]; counts: ReadonlyMap<string, number>; total: number; truncated: boolean }>> {
  const supabase = await createClient();
  const { data: liveData, error: liveError } = await supabase
    .from("workflow_request_assignees")
    .select("request_id, step_position, created_at")
    .eq("user_id", userId)
    .eq("kind", "approver")
    .is("released_at", null)
    .order("created_at", { ascending: true })
    .order("request_id", { ascending: true })
    .limit(INBOX_LIMIT + 1);
  if (liveError) return { data: null, failure: { event: "take_action.assignments", error: liveError } };
  const live = parse(ApproverRow, liveData, "take_action.assignments_shape");
  if (live.failure) return live;
  if (live.data.length === 0) return { data: { rows: [], counts: new Map(), total: 0, truncated: false }, failure: null };

  const { data: requestData, error: requestError } = await supabase
    .from("workflow_requests")
    .select(REQUEST_COLUMNS)
    .in("id", [...new Set(live.data.map((a) => a.request_id))])
    .eq("status", "pending");
  if (requestError) return { data: null, failure: { event: "take_action.requests", error: requestError } };
  const requests = parse(RequestRow, requestData, "take_action.requests_shape");
  if (requests.failure) return requests;

  // Only on the request's current step: an assignment of a step already past waits on nothing. One row per request.
  // The row past INBOX_LIMIT only says there are more: it is not counted.
  const byId = new Map(requests.data.map((r) => [r.id, r]));
  const seen = new Set<string>();
  const waiting = live.data.slice(0, INBOX_LIMIT).flatMap((a) => {
    const request = byId.get(a.request_id);
    if (!request || request.current_step_position !== a.step_position || seen.has(request.id)) return [];
    seen.add(request.id);
    return [{ request, receivedAt: a.created_at }];
  });
  // Every type's count, and the oldest TAKE_ACTION_READ of each, in the same order (the oldest first).
  const counts = new Map<string, number>();
  const shown = waiting.filter(({ request }) => {
    const before = counts.get(request.object_type) ?? 0;
    counts.set(request.object_type, before + 1);
    return before < TAKE_ACTION_READ;
  });
  const truncated = live.data.length > INBOX_LIMIT;
  if (shown.length === 0) return { data: { rows: [], counts, total: 0, truncated }, failure: null };

  // The step's number among the ones the request has reached: positions keep gaps (10, 20), so the stored one would read wrong.
  const { data: stepData, error: stepError } = await supabase
    .from("workflow_request_assignees")
    .select("request_id, step_position")
    .in("request_id", shown.map(({ request }) => request.id));
  if (stepError) return { data: null, failure: { event: "take_action.steps", error: stepError } };
  const steps = parse(StepRow, stepData, "take_action.steps_shape");
  if (steps.failure) return steps;
  const reached = new Map<string, Set<number>>();
  for (const s of steps.data) reached.set(s.request_id, (reached.get(s.request_id) ?? new Set()).add(s.step_position));
  const stepOf = (request: RequestRow) => [...(reached.get(request.id) ?? [])].filter((p) => p <= request.current_step_position).length;
  // The person's own assignment is on the current step: a request without it is a failed read (D45), never «Paso 0».
  if (shown.some(({ request }) => stepOf(request) < 1)) {
    return { data: null, failure: { event: "take_action.steps_missing", error: new Error("a request's current step is not readable") } };
  }

  const nameOf = await names(supabase, shown.flatMap(({ request }) => [request.subject_user_id, request.initiator_user_id]));
  if (nameOf.failure) return nameOf;
  const titleOf = await titles(supabase, shown.map(({ request }) => request.definition_id));
  if (titleOf.failure) return titleOf;

  return {
    data: {
      rows: shown.map(({ request, receivedAt }) => ({
        id: request.id,
        title: titleOf.data(request.definition_id),
        subjectName: nameOf.data(request.subject_user_id),
        initiatorName: nameOf.data(request.initiator_user_id),
        step: stepOf(request),
        receivedAt,
        objectType: request.object_type,
      })),
      counts,
      total: waiting.length,
      truncated,
    },
    failure: null,
  };
}

/** One request the person may read; data null when RLS shows them none (missing or not theirs, the same 404). */
export async function loadRequest(userId: string, requestId: string): Promise<Read<RequestDetail | null>> {
  const supabase = await createClient();
  const { data: requestData, error } = await supabase.from("workflow_requests").select(REQUEST_COLUMNS).eq("id", requestId).maybeSingle();
  if (error) return { data: null, failure: { event: "inbox.request", error } };
  if (!requestData) return { data: null, failure: null };
  const parsed = RequestRow.safeParse(requestData);
  if (!parsed.success) return { data: null, failure: { event: "inbox.request_shape", error: parsed.error } };
  const request = parsed.data;

  const { data: mineData, error: mineError } = await supabase
    .from("workflow_request_assignees")
    .select("request_id, kind, step_position, released_at")
    .eq("request_id", requestId)
    .eq("user_id", userId);
  if (mineError) return { data: null, failure: { event: "inbox.my_assignments", error: mineError } };
  const mine = parse(AssignmentRow, mineData, "inbox.my_assignments_shape");
  if (mine.failure) return mine;
  const ccOnly = request.initiator_user_id !== userId && mine.data.length > 0 && mine.data.every((a) => a.kind === "cc");
  const live = mine.data.filter((a) => a.released_at === null);

  const { data: logData, error: logError } = await supabase
    .from("workflow_actions")
    .select("id, action, actor_user_id, delegate_to_user_id, comment, created_at")
    .eq("request_id", requestId)
    .order("created_at", { ascending: true });
  if (logError) return { data: null, failure: { event: "inbox.log", error: logError } };
  const log = parse(LogRow, logData, "inbox.log_shape");
  if (log.failure) return log;

  const nameOf = await names(supabase, [
    request.subject_user_id,
    request.initiator_user_id,
    ...log.data.map((e) => e.actor_user_id),
    ...log.data.flatMap((e) => (e.delegate_to_user_id ? [e.delegate_to_user_id] : [])),
  ]);
  if (nameOf.failure) return nameOf;
  const titleOf = await titles(supabase, [request.definition_id]);
  if (titleOf.failure) return titleOf;
  // D66 (PR 5h): the EC change it carries, read as its participants may (ec_pending_change_values()).
  const change = isEcTable(request.object_type) ? await loadPendingChange(request.id) : { data: null, failure: null };
  if (change.failure) return change;

  return {
    data: {
      id: request.id,
      title: titleOf.data(request.definition_id),
      subjectName: nameOf.data(request.subject_user_id),
      initiatorName: nameOf.data(request.initiator_user_id),
      status: request.status,
      role: roleOn(request, userId, live),
      createdAt: request.created_at,
      updatedAt: request.updated_at,
      ccOnly,
      log: log.data.map((e) => ({
        id: e.id,
        action: e.action,
        actorName: nameOf.data(e.actor_user_id),
        delegateName: e.delegate_to_user_id ? nameOf.data(e.delegate_to_user_id) : null,
        comment: e.comment,
        createdAt: e.created_at,
      })),
      actions: allowedActions(request, userId, live),
      change: change.data,
    },
    failure: null,
  };
}
