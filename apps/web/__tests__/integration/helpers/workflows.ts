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

/** The types a test added to the closed list, for TestWorld.cleanup() to take out. */
const listedByTests = new Set<string>();

/**
 * D64 (PR 3d): a workflow works only with a type of the closed list
 * (workflow_object_types), so a test's own type is listed first, as a
 * migration does for a real one, with EC's module, which the database never
 * switches off. The database is shared by the files, which run one by one: cleanup() takes them out again.
 */
export async function listObjectTypes(db: pg.Client | pg.PoolClient, types: string[]): Promise<void> {
  const { rows } = await db.query<{ object_type: string }>(
    `INSERT INTO public.workflow_object_types (object_type, module) SELECT t, 'ec' FROM unnest($1::text[]) AS t
     ON CONFLICT (object_type) DO NOTHING RETURNING object_type`,
    [types],
  );
  for (const { object_type } of rows) listedByTests.add(object_type);
}

export async function unlistTestObjectTypes(db: pg.Client | pg.PoolClient): Promise<void> {
  await db.query("DELETE FROM public.workflow_object_types WHERE object_type = ANY($1::text[])", [[...listedByTests]]);
  listedByTests.clear();
}

export async function publishedDefinition(
  db: pg.Client,
  input: { tenantId: string; code: string; steps: FixtureStep[]; name?: string; objectType?: string; version?: number; description?: string | null; /** Leaves the type out of the closed list: a type nobody assigned to a module. */ unlisted?: boolean },
): Promise<string> {
  const objectType = input.objectType ?? `obj-${input.code}`;
  if (!input.unlisted) await listObjectTypes(db, [objectType]);
  const { rows: [definition] } = await db.query<{ id: string }>(
    `INSERT INTO public.workflow_definitions (tenant_id, code, version, name, description, object_type)
     VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
    [input.tenantId, input.code, input.version ?? 1, input.name ?? input.code, input.description ?? null, objectType],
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
