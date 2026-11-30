// D59 (PR 3): the reads of the inbox «Mis pendientes». Every query goes
// through the session's Supabase client, so RLS decides what each person reads
// (20261130030000_d59_workflow_inbox_reads.sql): the requests they started or
// were assigned to, the log except for CC, and their assignments. Nothing here
// writes; the actions go through the engine (engine.ts).
import "server-only";
import { createClient } from "@/lib/supabase/server";
import type { WorkflowAction, WorkflowRequestStatus } from "./engine";

export type InboxRole = "approver" | "contributor" | "cc" | "initiator";

/** A failed read, with the event safeError() logs it under (D45). */
export type ReadFailure = { event: string; error: unknown };
type Read<T> = { data: T; failure: null } | { data: null; failure: ReadFailure };

export interface InboxRow {
  id: string;
  title: string;
  subjectName: string;
  status: WorkflowRequestStatus;
  role: InboxRole;
  updatedAt: string;
}

export interface RequestLogEntry {
  id: string;
  action: string;
  actorName: string;
  delegateName: string | null;
  comment: string | null;
  stepPosition: number;
  createdAt: string;
}

export interface RequestDetail {
  id: string;
  title: string;
  subjectName: string;
  initiatorName: string;
  status: WorkflowRequestStatus;
  stepPosition: number;
  createdAt: string;
  updatedAt: string;
  /** Only CC on this request: the log is not theirs to read (RLS returns none). */
  ccOnly: boolean;
  log: RequestLogEntry[];
  /** What the session's user may do on it now, the primary one first. */
  actions: InboxActionName[];
}

export type InboxActionName = WorkflowAction;

type RequestRow = {
  id: string;
  definition_id: string;
  status: WorkflowRequestStatus;
  current_step_position: number;
  initiator_user_id: string;
  subject_user_id: string;
  created_at: string;
  updated_at: string;
};
type AssignmentRow = { request_id: string; kind: "approver" | "contributor" | "cc"; step_position: number };

const REQUEST_COLUMNS = "id, definition_id, status, current_step_position, initiator_user_id, subject_user_id, created_at, updated_at";
const OPEN: WorkflowRequestStatus[] = ["pending", "sent_back"];

type Supabase = Awaited<ReturnType<typeof createClient>>;

/** "First Last" of each person, read as RLS allows (D47: names are readable in the tenant). */
async function names(supabase: Supabase, ids: string[]): Promise<Read<Map<string, string>>> {
  const unique = [...new Set(ids)];
  if (unique.length === 0) return { data: new Map(), failure: null };
  const { data, error } = await supabase.from("users").select("id, first_name, last_name").in("id", unique);
  if (error) return { data: null, failure: { event: "inbox.names", error } };
  return { data: new Map(data.map((u) => [u.id as string, `${u.first_name} ${u.last_name}`])), failure: null };
}

async function titles(supabase: Supabase, definitionIds: string[]): Promise<Read<Map<string, string>>> {
  const unique = [...new Set(definitionIds)];
  if (unique.length === 0) return { data: new Map(), failure: null };
  const { data, error } = await supabase.from("workflow_definitions").select("id, name").in("id", unique);
  if (error) return { data: null, failure: { event: "inbox.definitions", error } };
  return { data: new Map(data.map((d) => [d.id as string, d.name as string])), failure: null };
}

/** The role that puts a request in the person's inbox, or null when it waits on nothing of theirs. */
function roleOn(request: RequestRow, userId: string, live: AssignmentRow[]): InboxRole | null {
  const onStep = live.filter((a) => a.request_id === request.id && a.step_position === request.current_step_position);
  if (request.status === "pending" && onStep.some((a) => a.kind === "approver")) return "approver";
  if (request.status === "pending" && onStep.some((a) => a.kind === "contributor")) return "contributor";
  if (request.initiator_user_id === userId) return "initiator";
  if (onStep.some((a) => a.kind === "cc")) return "cc";
  return null;
}

/** The open requests that wait on the person, or that they started, newest change first. */
export async function loadInbox(userId: string): Promise<Read<InboxRow[]>> {
  const supabase = await createClient();
  const { data: live, error: liveError } = await supabase
    .from("workflow_request_assignees")
    .select("request_id, kind, step_position")
    .eq("user_id", userId)
    .is("released_at", null);
  if (liveError) return { data: null, failure: { event: "inbox.assignments", error: liveError } };

  const { data: requests, error: requestsError } = await supabase
    .from("workflow_requests")
    .select(REQUEST_COLUMNS)
    .in("status", OPEN)
    .order("updated_at", { ascending: false });
  if (requestsError) return { data: null, failure: { event: "inbox.requests", error: requestsError } };

  const mine = (requests as RequestRow[])
    .map((request) => ({ request, role: roleOn(request, userId, live as AssignmentRow[]) }))
    .filter((row): row is { request: RequestRow; role: InboxRole } => row.role !== null);

  const people = await names(supabase, mine.map(({ request }) => request.subject_user_id));
  if (people.failure) return people;
  const workflows = await titles(supabase, mine.map(({ request }) => request.definition_id));
  if (workflows.failure) return workflows;

  return {
    data: mine.map(({ request, role }) => ({
      id: request.id,
      title: workflows.data.get(request.definition_id) ?? "",
      subjectName: people.data.get(request.subject_user_id) ?? "",
      status: request.status,
      role,
      updatedAt: request.updated_at,
    })),
    failure: null,
  };
}

/** What the person may do now; the engine checks it again (PR 2). */
function allowedActions(request: RequestRow, userId: string, live: AssignmentRow[]): InboxActionName[] {
  const onStep = live.filter((a) => a.step_position === request.current_step_position);
  const pending = request.status === "pending";
  const open = OPEN.includes(request.status);
  const isInitiator = request.initiator_user_id === userId;
  if (pending && onStep.some((a) => a.kind === "approver")) {
    return ["approve", "send_back", "reject", "delegate", "comment"];
  }
  const actions: InboxActionName[] = [];
  if (isInitiator && request.status === "sent_back") actions.push("resubmit");
  if (open && (isInitiator || (pending && onStep.some((a) => a.kind === "contributor")))) actions.push("comment");
  if (isInitiator && open) actions.push("cancel");
  return actions;
}

/** One request the person may read, or null when RLS shows them none (missing or not theirs). */
export async function loadRequest(userId: string, requestId: string): Promise<Read<RequestDetail | null>> {
  const supabase = await createClient();
  const { data: request, error } = await supabase.from("workflow_requests").select(REQUEST_COLUMNS).eq("id", requestId).maybeSingle();
  if (error) return { data: null, failure: { event: "inbox.request", error } };
  if (!request) return { data: null, failure: null };
  const row = request as RequestRow;

  const { data: mine, error: mineError } = await supabase
    .from("workflow_request_assignees")
    .select("request_id, kind, step_position, released_at")
    .eq("request_id", requestId)
    .eq("user_id", userId);
  if (mineError) return { data: null, failure: { event: "inbox.my_assignments", error: mineError } };
  const assignments = mine as (AssignmentRow & { released_at: string | null })[];
  const ccOnly = row.initiator_user_id !== userId && assignments.length > 0 && assignments.every((a) => a.kind === "cc");

  const { data: log, error: logError } = await supabase
    .from("workflow_actions")
    .select("id, action, actor_user_id, delegate_to_user_id, comment, step_position, created_at")
    .eq("request_id", requestId)
    .order("created_at", { ascending: true });
  if (logError) return { data: null, failure: { event: "inbox.log", error: logError } };

  type LogRow = { id: string; action: string; actor_user_id: string; delegate_to_user_id: string | null; comment: string | null; step_position: number; created_at: string };
  const entries = log as LogRow[];
  const people = await names(supabase, [
    row.subject_user_id,
    row.initiator_user_id,
    ...entries.map((e) => e.actor_user_id),
    ...entries.flatMap((e) => (e.delegate_to_user_id ? [e.delegate_to_user_id] : [])),
  ]);
  if (people.failure) return people;
  const workflows = await titles(supabase, [row.definition_id]);
  if (workflows.failure) return workflows;
  const nameOf = (id: string) => people.data.get(id) ?? "";

  return {
    data: {
      id: row.id,
      title: workflows.data.get(row.definition_id) ?? "",
      subjectName: nameOf(row.subject_user_id),
      initiatorName: nameOf(row.initiator_user_id),
      status: row.status,
      stepPosition: row.current_step_position,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      ccOnly,
      log: entries.map((e) => ({
        id: e.id,
        action: e.action,
        actorName: nameOf(e.actor_user_id),
        delegateName: e.delegate_to_user_id ? nameOf(e.delegate_to_user_id) : null,
        comment: e.comment,
        stepPosition: e.step_position,
        createdAt: e.created_at,
      })),
      actions: allowedActions(row, userId, assignments.filter((a) => a.released_at === null)),
    },
    failure: null,
  };
}
