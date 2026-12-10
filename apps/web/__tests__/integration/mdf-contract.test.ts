import { afterAll, beforeAll, describe, expect, it } from "vitest";
import pg from "pg";
import { integrationEnv } from "./helpers/env";
import { TestWorld, type TestTenant, type TestUser } from "./helpers/world";

/**
 * D66 (Phase 11, PR 5b): the foundation contract, checked for every
 * foundation row of mdf_objects against the local database (the catalog
 * test), and its guards exercised: an immutable code, the validity window,
 * labels per locale with name as the es-MX mirror, ENABLE + FORCE RLS, no
 * DELETE, writes by column for prisma_app only, the department code backfill,
 * the parent cycle and the time zone.
 */

const env = integrationEnv();
const db = new pg.Client({ connectionString: env.dbUrl });
await db.connect();
const app = new pg.Client({ connectionString: env.prismaAppDbUrl });
await app.connect();
const world = new TestWorld(env, db);

let a: TestTenant;
let b: TestTenant;
let editor: TestUser;

type Foundation = { code: string; table_name: string; labels_table: string; code_column: string; name_column: string };
let objects: Foundation[] = [];

function claimsOf(user: TestUser, aal: "aal1" | "aal2"): string {
  const claims = JSON.parse(Buffer.from(user.token.split(".")[1], "base64url").toString()) as Record<string, unknown>;
  return JSON.stringify({ ...claims, aal });
}

/** Runs `fn` as prisma_app (the Server Actions' role) with the user's claims, rolled back. */
async function asApp<T>(user: TestUser, fn: () => Promise<T>, aal: "aal1" | "aal2" = "aal2"): Promise<T> {
  await app.query("BEGIN");
  try {
    await app.query("SELECT set_config('request.jwt.claims', $1, true)", [claimsOf(user, aal)]);
    return await fn();
  } finally {
    await app.query("ROLLBACK");
  }
}

type Failure = { code?: string; message: string; detail?: string } | null;
async function failure(client: pg.Client, sql: string, params: unknown[] = []): Promise<Failure> {
  await client.query("SAVEPOINT s");
  try {
    await client.query(sql, params);
    await client.query("RELEASE SAVEPOINT s");
    return null;
  } catch (error) {
    await client.query("ROLLBACK TO SAVEPOINT s");
    const e = error as { code?: string; message: string; detail?: string };
    return { code: e.code, message: e.message, detail: e.detail };
  }
}

beforeAll(async () => {
  a = await world.createTenant();
  b = await world.createTenant();
  const role = await world.createCustomRole(a.id, [["ec.manage_org_structure", "edit"], ["admin_center.access", "view"]], "all");
  editor = a.manager;
  await world.grantRoleTo(a.id, role, editor.userId);
  const { rows } = await db.query<Foundation>(
    "SELECT code, table_name, labels_table, code_column, name_column FROM public.mdf_objects WHERE kind = 'foundation' ORDER BY sort_order",
  );
  objects = rows;
});

afterAll(async () => {
  try {
    await world.cleanup();
  } finally {
    await app.end();
    await db.end();
  }
});

describe("the foundation contract, for every foundation object (D66, PR 5b; the catalog test)", () => {
  it("lists the four organization objects, from PR 5c the event reasons and from PR 5d the job structures", () => {
    expect(objects.map((o) => o.code)).toEqual([
      "legal_entity",
      "business_unit",
      "location",
      "department",
      "event_reason",
      "job_family",
      "job_role",
      "job_classification",
    ]);
  });

  it("the job structures keep their code and name columns (D66 (b)); every other object uses code and name", () => {
    const columns = Object.fromEntries(objects.map((o) => [o.code, [o.code_column, o.name_column]]));
    expect(columns).toMatchObject({
      job_family: ["family_code", "name"],
      job_role: ["role_code", "name"],
      job_classification: ["job_code", "title"],
    });
    for (const o of objects.filter((x) => !x.code.startsWith("job_"))) expect([o.code_column, o.name_column], o.code).toEqual(["code", "name"]);
  });

  it("the record table: code NOT NULL and unique per tenant, UNIQUE (tenant_id, id), status, a validity window", async () => {
    for (const o of objects) {
      const { rows: cols } = await db.query<{ column_name: string; is_nullable: string; data_type: string }>(
        `SELECT column_name, is_nullable, data_type FROM information_schema.columns
          WHERE table_schema = 'public' AND table_name = $1
            AND column_name IN ($2, $3, 'status', 'effective_start', 'effective_end', 'updated_by')`,
        [o.table_name, o.code_column, o.name_column],
      );
      const byName = Object.fromEntries(cols.map((c) => [c.column_name, c]));
      expect(byName, o.table_name).toEqual({
        [o.code_column]: { column_name: o.code_column, is_nullable: "NO", data_type: "text" },
        effective_end: { column_name: "effective_end", is_nullable: "YES", data_type: "date" },
        effective_start: { column_name: "effective_start", is_nullable: "NO", data_type: "date" },
        [o.name_column]: { column_name: o.name_column, is_nullable: "NO", data_type: "text" },
        status: { column_name: "status", is_nullable: "NO", data_type: "text" },
        updated_by: { column_name: "updated_by", is_nullable: "YES", data_type: "uuid" },
      });
      const { rows: uniques } = await db.query<{ def: string }>(
        `SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint
          WHERE conrelid = ('public.' || $1)::regclass AND contype = 'u' ORDER BY 1`,
        [o.table_name],
      );
      expect(uniques.map((u) => u.def), o.table_name).toEqual([`UNIQUE (tenant_id, ${o.code_column})`, "UNIQUE (tenant_id, id)"].sort());
      const { rows: checks } = await db.query<{ def: string }>(
        `SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conrelid = ('public.' || $1)::regclass AND contype = 'c'`,
        [o.table_name],
      );
      const defs = checks.map((c) => c.def).join("\n");
      expect(defs, o.table_name).toContain("status = ANY (ARRAY['active'::text, 'inactive'::text])");
      expect(defs, o.table_name).toContain("(effective_end IS NULL) OR (effective_end >= effective_start)");
    }
  });

  it("the labels table: one label per record and locale (es-MX, en-US), its FK to the record within the tenant", async () => {
    for (const o of objects) {
      const { rows } = await db.query<{ def: string }>(
        `SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint
          WHERE conrelid = ('public.' || $1)::regclass AND contype IN ('p', 'f', 'c') ORDER BY 1`,
        [o.labels_table],
      );
      const defs = rows.map((r) => r.def);
      expect(defs, o.labels_table).toContain("PRIMARY KEY (tenant_id, record_id, locale)");
      expect(defs, o.labels_table).toContain(`FOREIGN KEY (tenant_id, record_id) REFERENCES ${o.table_name}(tenant_id, id) ON DELETE CASCADE`);
      expect(defs.join("\n"), o.labels_table).toContain("locale = ANY (ARRAY['es-MX'::text, 'en-US'::text])");
    }
  });

  it("ENABLE + FORCE RLS on the record and labels tables", async () => {
    for (const o of objects) {
      const { rows } = await db.query<{ relname: string }>(
        `SELECT relname FROM pg_class WHERE relname IN ($1, $2) AND relnamespace = 'public'::regnamespace
           AND relrowsecurity AND relforcerowsecurity ORDER BY 1`,
        [o.table_name, o.labels_table],
      );
      expect(rows.map((r) => r.relname).sort(), o.code).toEqual([o.labels_table, o.table_name].sort());
    }
  });

  it("no DELETE: no role holds the privilege, and a RESTRICTIVE USING (false) policy locks it for every app role", async () => {
    for (const o of objects) {
      for (const table of [o.table_name, o.labels_table]) {
        const { rows: grants } = await db.query(
          `SELECT grantee FROM information_schema.role_table_grants
            WHERE table_schema = 'public' AND table_name = $1 AND privilege_type IN ('DELETE', 'TRUNCATE')
              AND grantee IN ('PUBLIC', 'anon', 'authenticated', 'prisma_app', 'service_role')`,
          [table],
        );
        expect(grants, table).toEqual([]);
        const { rows: policies } = await db.query<{ roles: string[]; qual: string; permissive: string }>(
          "SELECT roles::text[] AS roles, qual, permissive FROM pg_policies WHERE schemaname = 'public' AND tablename = $1 AND cmd = 'DELETE'",
          [table],
        );
        expect(policies, table).toEqual([{ roles: ["authenticated", "prisma_app", "service_role"], qual: "false", permissive: "RESTRICTIVE" }]);
      }
    }
  });

  it("writes by column for prisma_app only: no table-level INSERT or UPDATE for anyone, none at all for anon and authenticated", async () => {
    for (const o of objects) {
      for (const table of [o.table_name, o.labels_table]) {
        const { rows: tableLevel } = await db.query(
          `SELECT grantee, privilege_type FROM information_schema.role_table_grants
            WHERE table_schema = 'public' AND table_name = $1 AND privilege_type IN ('INSERT', 'UPDATE')
              AND grantee IN ('PUBLIC', 'anon', 'authenticated', 'prisma_app', 'service_role')`,
          [table],
        );
        expect(tableLevel, table).toEqual([]);
        const { rows: columns } = await db.query<{ grantee: string }>(
          `SELECT DISTINCT grantee FROM information_schema.column_privileges
            WHERE table_schema = 'public' AND table_name = $1 AND privilege_type IN ('INSERT', 'UPDATE')
              AND grantee IN ('PUBLIC', 'anon', 'authenticated', 'prisma_app', 'service_role')`,
          [table],
        );
        expect(columns.map((c) => c.grantee), table).toEqual(["prisma_app"]);
      }
      // Never UPDATE on the identity, the mirror or the stamps.
      const { rows: frozen } = await db.query<{ column_name: string }>(
        `SELECT column_name FROM information_schema.column_privileges
          WHERE table_schema = 'public' AND table_name = $1 AND grantee = 'prisma_app' AND privilege_type = 'UPDATE'
            AND column_name IN ('id', 'tenant_id', $2, $3, 'created_at', 'updated_at', 'updated_by')`,
        [o.table_name, o.code_column, o.name_column],
      );
      expect(frozen, o.table_name).toEqual([]);
    }
  });

  it("the guards are SECURITY DEFINER with an empty search_path and run on every foundation table", async () => {
    const { rows: fns } = await db.query<{ name: string; secdef: boolean; config: string[] }>(
      `SELECT proname AS name, prosecdef AS secdef, proconfig AS config FROM pg_proc
        WHERE pronamespace = 'public'::regnamespace
          AND proname IN ('mdf_foundation_guard', 'mdf_labels_guard', 'mdf_name_to_label', 'mdf_label_to_name',
                          'mdf_records_in_use_guard', 'mdf_reference_check', 'mdf_department_cycle_guard', 'mdf_timezone_check')
        ORDER BY 1`,
    );
    expect(fns).toHaveLength(8);
    for (const fn of fns) expect(fn, fn.name).toMatchObject({ secdef: true, config: ['search_path=""'] });
    for (const o of objects) {
      const { rows } = await db.query<{ tgname: string }>(
        "SELECT tgname FROM pg_trigger WHERE tgrelid = ('public.' || $1)::regclass AND NOT tgisinternal ORDER BY 1",
        [o.table_name],
      );
      const names = rows.map((r) => r.tgname);
      for (const suffix of ["mdf_guard", "mdf_name", "mdf_in_use"]) expect(names, o.table_name).toContain(`${o.table_name}_${suffix}`);
    }
  });

  it("PR 5d: each guard reads the registry's code and name columns, through its trigger's argument (none: code and name)", async () => {
    const triggerOf = async (table: string, name: string) => {
      const { rows } = await db.query<{ args: string; def: string }>(
        `SELECT encode(tgargs, 'escape') AS args, pg_get_triggerdef(oid) AS def FROM pg_trigger
          WHERE tgrelid = ('public.' || $1)::regclass AND tgname = $2`,
        [table, name],
      );
      expect(rows, `${table}.${name}`).toHaveLength(1);
      // tgargs: each argument followed by a NUL, shown as \000.
      return { args: rows[0].args.split("\\000").filter(Boolean), def: rows[0].def };
    };
    for (const o of objects) {
      const guard = await triggerOf(o.table_name, `${o.table_name}_mdf_guard`);
      expect(guard.args, o.table_name).toEqual(o.code_column === "code" ? [] : [o.code_column]);
      const name = await triggerOf(o.table_name, `${o.table_name}_mdf_name`);
      expect(name.args, o.table_name).toEqual(o.name_column === "name" ? [] : [o.name_column]);
      expect(name.def, o.table_name).toContain(`AFTER INSERT OR UPDATE OF ${o.name_column} ON public.${o.table_name}`);
      const label = await triggerOf(o.labels_table, `${o.labels_table}_mdf_name`);
      expect(label.args, o.labels_table).toEqual(o.name_column === "name" ? [] : [o.name_column]);
    }
  });
});

describe("the contract's guards (D66, PR 5b)", () => {
  it("the code never changes, not even for the platform; nor the id, the tenant or created_at", async () => {
    const { rows } = await db.query<{ id: string }>(
      "INSERT INTO public.locations (tenant_id, code, name) VALUES ($1, 'IT-FROZEN', 'Congelada') RETURNING id",
      [a.id],
    );
    await db.query("BEGIN");
    try {
      expect(await failure(db, "UPDATE public.locations SET code = 'IT-OTHER' WHERE id = $1", [rows[0].id])).toMatchObject({
        code: "42501",
        message: "mdf.identity_frozen",
      });
      expect(await failure(db, "UPDATE public.locations SET created_at = now() - interval '1 day' WHERE id = $1", [rows[0].id])).toMatchObject({
        message: "mdf.identity_frozen",
      });
    } finally {
      await db.query("ROLLBACK");
    }
    // prisma_app is refused before the trigger: it holds no UPDATE on code.
    await asApp(editor, async () => {
      expect(await failure(app, "UPDATE public.locations SET code = 'IT-OTHER' WHERE id = $1", [rows[0].id])).toMatchObject({ code: "42501" });
    });
  });

  it("a new record gets its es-MX label from name; a changed es-MX label changes name; updated_by is the session's user", async () => {
    await asApp(editor, async () => {
      const { rows } = await app.query<{ id: string; updated_by: string }>(
        "INSERT INTO public.locations (tenant_id, code, name) VALUES ($1, 'IT-LABEL', 'Planta Norte') RETURNING id, updated_by",
        [a.id],
      );
      expect(rows[0].updated_by).toBe(editor.userId);
      const id = rows[0].id;
      const label = async () =>
        (await app.query("SELECT locale, label FROM public.location_labels WHERE record_id = $1 ORDER BY locale", [id])).rows;
      expect(await label()).toEqual([{ locale: "es-MX", label: "Planta Norte" }]);
      await app.query("INSERT INTO public.location_labels (tenant_id, record_id, locale, label) VALUES ($1, $2, 'en-US', 'North Plant')", [a.id, id]);
      await app.query("UPDATE public.location_labels SET label = 'Planta Norte II' WHERE record_id = $1 AND locale = 'es-MX'", [id]);
      expect((await app.query("SELECT name FROM public.locations WHERE id = $1", [id])).rows).toEqual([{ name: "Planta Norte II" }]);
      expect(await label()).toEqual([
        { locale: "en-US", label: "North Plant" },
        { locale: "es-MX", label: "Planta Norte II" },
      ]);
      // A label's locale and record never change, and labels are never deleted.
      expect(await failure(app, "UPDATE public.location_labels SET locale = 'en-US' WHERE record_id = $1 AND locale = 'es-MX'", [id])).toMatchObject({
        code: "42501",
      });
      expect(await failure(app, "DELETE FROM public.location_labels WHERE record_id = $1", [id])).toMatchObject({ code: "42501" });
      // prisma_app never writes name directly.
      expect(await failure(app, "UPDATE public.locations SET name = 'Otra' WHERE id = $1", [id])).toMatchObject({ code: "42501" });
    });
  });

  it("the validity window: an end before the start is refused", async () => {
    await asApp(editor, async () => {
      expect(
        await failure(app, "INSERT INTO public.locations (tenant_id, code, name, effective_start, effective_end) VALUES ($1, 'IT-WIN', 'Ventana', '2027-01-02', '2027-01-01')", [a.id]),
      ).toMatchObject({ code: "23514" });
      expect(
        await failure(app, "INSERT INTO public.locations (tenant_id, code, name, effective_start, effective_end) VALUES ($1, 'IT-WIN', 'Ventana', '2027-01-01', '2027-01-01')", [a.id]),
      ).toBeNull();
    });
  });

  it("a location's time zone is an IANA name; the country a code of the country picklist", async () => {
    await asApp(editor, async () => {
      expect(
        await failure(app, "INSERT INTO public.locations (tenant_id, code, name, timezone) VALUES ($1, 'IT-TZ', 'Zona', 'Mars/Olympus')", [a.id]),
      ).toMatchObject({ code: "23514", message: "mdf.timezone_invalid" });
      expect(
        await failure(app, "INSERT INTO public.locations (tenant_id, code, name, timezone) VALUES ($1, 'IT-TZ', 'Zona', 'posix/America/Mexico_City')", [a.id]),
      ).toMatchObject({ message: "mdf.timezone_invalid" });
      expect(
        await failure(app, "INSERT INTO public.locations (tenant_id, code, name, timezone, country) VALUES ($1, 'IT-TZ', 'Zona', 'America/Bogota', 'CO')", [a.id]),
      ).toBeNull();
      expect(
        await failure(app, "INSERT INTO public.legal_entities (tenant_id, code, name, country) VALUES ($1, 'IT-LE', 'Entidad', 'Mexico')", [a.id]),
      ).toMatchObject({ code: "23514", message: "picklist.code_not_offered", detail: "country" });
    });
  });

  it("the lengths the registry declares are CHECKs: an RFC is 12 or 13 characters", async () => {
    await asApp(editor, async () => {
      expect(await failure(app, "INSERT INTO public.legal_entities (tenant_id, code, name, rfc) VALUES ($1, 'IT-RFC', 'E', 'ABC')", [a.id])).toMatchObject({
        code: "23514",
      });
      expect(
        await failure(app, "INSERT INTO public.legal_entities (tenant_id, code, name, rfc) VALUES ($1, 'IT-RFC', 'E', 'ABC010101AB1')", [a.id]),
      ).toBeNull();
    });
  });

  it("a department's parent can be neither itself nor one of its descendants", async () => {
    const { rows } = await db.query<{ id: string; code: string }>(
      `INSERT INTO public.departments (tenant_id, code, name) VALUES ($1, 'IT-TOP', 'Arriba'), ($1, 'IT-MID', 'Medio'), ($1, 'IT-LOW', 'Abajo')
       RETURNING id, code`,
      [a.id],
    );
    const id = Object.fromEntries(rows.map((r) => [r.code, r.id]));
    await db.query("UPDATE public.departments SET parent_id = $1 WHERE id = $2", [id["IT-TOP"], id["IT-MID"]]);
    await db.query("UPDATE public.departments SET parent_id = $1 WHERE id = $2", [id["IT-MID"], id["IT-LOW"]]);
    await asApp(editor, async () => {
      expect(await failure(app, "UPDATE public.departments SET parent_id = id WHERE id = $1", [id["IT-TOP"]])).toMatchObject({ code: "23514" });
      expect(await failure(app, "UPDATE public.departments SET parent_id = $1 WHERE id = $2", [id["IT-LOW"], id["IT-TOP"]])).toMatchObject({
        code: "23514",
        message: "mdf.parent_cycle",
      });
      expect(await failure(app, "UPDATE public.departments SET parent_id = NULL WHERE id = $1", [id["IT-LOW"]])).toBeNull();
    });
  });

  it("the key, AAL2 and the tenant decide each write: an employee, the key without AAL2 and another tenant are refused", async () => {
    const insert = "INSERT INTO public.departments (tenant_id, code, name) VALUES ($1, 'IT-KEY', 'Clave')";
    await asApp(a.employee, async () => {
      expect(await failure(app, insert, [a.id])).toMatchObject({ code: "42501" });
    });
    await asApp(editor, async () => expect(await failure(app, insert, [a.id])).toMatchObject({ code: "42501" }), "aal1");
    await asApp(editor, async () => {
      expect(await failure(app, insert, [b.id])).toMatchObject({ code: "42501" });
      expect(await failure(app, insert, [a.id])).toBeNull();
    });
    // The Data API (authenticated) writes nothing, the administrator included.
    const { error } = await a.admin.client.from("departments").insert({ tenant_id: a.id, code: "IT-API", name: "API" });
    expect(error?.code).toBe("42501");
    const labels = await a.admin.client.from("department_labels").insert({ tenant_id: a.id, record_id: a.id, locale: "en-US", label: "x" });
    expect(labels.error?.code).toBe("42501");
  });

  it("every tenant reads its own records and labels, never another tenant's", async () => {
    await db.query("INSERT INTO public.locations (tenant_id, code, name) VALUES ($1, 'IT-READ-B', 'Ajena')", [b.id]);
    const own = await a.employee.client.from("location_labels").select("label");
    expect(own.error).toBeNull();
    expect(own.data?.map((r) => r.label)).not.toContain("Ajena");
    const theirs = await b.employee.client.from("locations").select("code").eq("code", "IT-READ-B");
    expect(theirs.data).toEqual([{ code: "IT-READ-B" }]);
  });
});

describe("departments without a code get D-0001, D-0002… in stable order (D66, PR 5b, question 7)", () => {
  it("per tenant, in name order, skipping codes already taken", async () => {
    await db.query("BEGIN");
    try {
      // As before the migration: code nullable, three departments without one, D-0002 already taken.
      await db.query("ALTER TABLE public.departments ALTER COLUMN code DROP NOT NULL");
      await db.query("ALTER TABLE public.departments DISABLE TRIGGER departments_mdf_guard");
      await db.query(
        `INSERT INTO public.departments (tenant_id, code, name) VALUES
           ($1, NULL, 'Zeta'), ($1, NULL, 'Alfa'), ($1, 'D-0002', 'Tomado'), ($1, NULL, 'Beta'), ($2, NULL, 'Otra')`,
        [a.id, b.id],
      );
      await db.query("SELECT public.mdf_department_code_backfill()");
      const { rows } = await db.query<{ tenant: string; name: string; code: string }>(
        `SELECT CASE tenant_id WHEN $1 THEN 'a' ELSE 'b' END AS tenant, name, code FROM public.departments
          WHERE tenant_id IN ($1, $2) AND name IN ('Zeta', 'Alfa', 'Tomado', 'Beta', 'Otra') ORDER BY 1, 3`,
        [a.id, b.id],
      );
      expect(rows).toEqual([
        { tenant: "a", name: "Alfa", code: "D-0001" },
        { tenant: "a", name: "Tomado", code: "D-0002" },
        { tenant: "a", name: "Beta", code: "D-0003" },
        { tenant: "a", name: "Zeta", code: "D-0004" },
        { tenant: "b", name: "Otra", code: "D-0001" },
      ]);
    } finally {
      await db.query("ROLLBACK");
    }
  });

  it("after the migration no department lacks a code, and the backfill is the platform's only", async () => {
    const { rows } = await db.query("SELECT 1 FROM public.departments WHERE code IS NULL");
    expect(rows).toEqual([]);
    const { rows: grants } = await db.query<{ ok: boolean }>(
      "SELECT has_function_privilege(r, 'public.mdf_department_code_backfill()', 'EXECUTE') AS ok FROM unnest(ARRAY['anon', 'authenticated', 'prisma_app', 'service_role']) r",
    );
    expect(grants.every((g) => !g.ok)).toBe(true);
  });
});
