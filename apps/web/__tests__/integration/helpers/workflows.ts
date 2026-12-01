import type pg from "pg";

/**
 * D59 (PR 6): a published workflow built the way the database allows it. A
 * route is written only while its definition is a live draft
 * (workflow_route_guard), so the steps and their participants go in first and
 * the owner publishes the draft afterwards. Runs on an owner connection (no
 * RLS); the app publishes through workflow_publish().
 */
export type FixtureParticipant = {
  role: "contributor" | "cc";
  type: string;
  roleId?: string;
  groupId?: string;
  user?: string;
};

export type FixtureStep = {
  type: string;
  role?: string;
  group?: string;
  user?: string;
  /** Defaults to 10, 20, 30… in the order given. */
  position?: number;
  participants?: FixtureParticipant[];
};

export async function publishedDefinition(
  db: pg.Client,
  input: { tenantId: string; code: string; steps: FixtureStep[]; name?: string; objectType?: string; version?: number; description?: string | null },
): Promise<string> {
  const { rows: [definition] } = await db.query<{ id: string }>(
    `INSERT INTO public.workflow_definitions (tenant_id, code, version, name, description, object_type)
     VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
    [input.tenantId, input.code, input.version ?? 1, input.name ?? input.code, input.description ?? null, input.objectType ?? `obj-${input.code}`],
  );
  for (const [i, step] of input.steps.entries()) {
    const { rows: [row] } = await db.query<{ id: string }>(
      `INSERT INTO public.workflow_steps (tenant_id, definition_id, position, assignee_type, role_id, group_id, user_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`,
      [input.tenantId, definition.id, step.position ?? (i + 1) * 10, step.type, step.role ?? null, step.group ?? null, step.user ?? null],
    );
    for (const p of step.participants ?? []) {
      await db.query(
        `INSERT INTO public.workflow_step_participants (tenant_id, step_id, participant_role, assignee_type, role_id, group_id, user_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [input.tenantId, row.id, p.role, p.type, p.roleId ?? null, p.groupId ?? null, p.user ?? null],
      );
    }
  }
  await db.query("UPDATE public.workflow_definitions SET status = 'published', published_at = now() WHERE id = $1", [definition.id]);
  return definition.id;
}
