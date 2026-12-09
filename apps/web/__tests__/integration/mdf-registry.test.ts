import { readFileSync } from "node:fs";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import pg from "pg";
import { integrationEnv } from "./helpers/env";
import { readRegistry, renderRegistry } from "../../../../scripts/gen-mdf-registry.mjs";
import { MDF_FIELDS, MDF_OBJECTS } from "@/lib/mdf/mdf.generated";
import { MDF_CSV_FIXED_COLUMNS } from "@/lib/mdf/csv";

/**
 * D66 (Phase 11, PR 5b): the framework's registry has one source, the
 * migrations that write mdf_objects and mdf_fields. The app reads the file the
 * script generates; this test fails when the file and the database differ, and
 * when the registry and the tables it describes differ (information_schema, in
 * both directions): a column missing from the registry would be missing from
 * «Gestionar datos», the CSV and the transport.
 */

const env = integrationEnv();
const db = new pg.Client({ connectionString: env.dbUrl });
await db.connect();

afterAll(async () => {
  await db.end();
});

const GENERATED = path.resolve(__dirname, "../../src/lib/mdf/mdf.generated.ts");

/** The columns every foundation table has besides its fields (D66, «The contract»). */
const CONTRACT = ["id", "tenant_id", "code", "name", "status", "effective_start", "effective_end", "created_at", "updated_at", "updated_by"];
/** The contract columns prisma_app may set on INSERT; the rest are the database's. */
const CONTRACT_INSERT = ["tenant_id", "code", "name", "status", "effective_start", "effective_end"];
/** The contract columns prisma_app may change; never id, tenant_id, code, name (the es-MX label's mirror) or the stamps. */
const CONTRACT_UPDATE = ["status", "effective_start", "effective_end"];

/** information_schema's type for each registry type. */
const SQL_TYPE: Record<string, string[]> = {
  text: ["text"],
  integer: ["integer", "bigint", "smallint"],
  decimal: ["numeric"],
  boolean: ["boolean"],
  date: ["date"],
  picklist: ["text"],
  object: ["uuid"],
  translatable: ["text"],
};

type Drift = string[];

/**
 * Every difference between the registry and the database for the foundation
 * objects, as readable lines; [] when they agree. Run inside the caller's
 * transaction, so the negative control can alter a table and roll back.
 */
async function drift(client: pg.Client): Promise<Drift> {
  const out: Drift = [];
  const { rows: objects } = await client.query<{ code: string; table_name: string; labels_table: string }>(
    "SELECT code, table_name, labels_table FROM public.mdf_objects WHERE kind = 'foundation' ORDER BY code",
  );
  for (const o of objects) {
    const { rows: columns } = await client.query<{ column_name: string; data_type: string; is_nullable: string }>(
      "SELECT column_name, data_type, is_nullable FROM information_schema.columns WHERE table_schema = 'public' AND table_name = $1",
      [o.table_name],
    );
    const { rows: fields } = await client.query<{ column_name: string; data_type: string; base_required: boolean; updatable: boolean }>(
      "SELECT column_name, data_type, base_required, updatable FROM public.mdf_fields WHERE object_code = $1",
      [o.code],
    );
    const fieldOf = new Map(fields.map((f) => [f.column_name, f]));
    for (const c of columns) {
      if (CONTRACT.includes(c.column_name)) continue;
      const f = fieldOf.get(c.column_name);
      if (!f) {
        out.push(`${o.table_name}.${c.column_name}: a column the registry does not list`);
        continue;
      }
      if (!SQL_TYPE[f.data_type].includes(c.data_type)) out.push(`${o.table_name}.${c.column_name}: ${f.data_type} in the registry, ${c.data_type} in the table`);
      if (f.base_required !== (c.is_nullable === "NO")) out.push(`${o.table_name}.${c.column_name}: base_required ${f.base_required}, nullable ${c.is_nullable}`);
    }
    const present = new Set(columns.map((c) => c.column_name));
    for (const name of CONTRACT) if (!present.has(name)) out.push(`${o.table_name}.${name}: a contract column the table lacks`);
    for (const f of fields) if (!present.has(f.column_name)) out.push(`${o.table_name}.${f.column_name}: a registry field the table lacks`);

    // prisma_app's column privileges are exactly the registry's: every field insertable,
    // the updatable ones updatable, and nothing else.
    const { rows: privileges } = await client.query<{ column_name: string; privilege_type: string }>(
      `SELECT column_name, privilege_type FROM information_schema.column_privileges
        WHERE table_schema = 'public' AND table_name = $1 AND grantee = 'prisma_app' AND privilege_type IN ('INSERT', 'UPDATE')`,
      [o.table_name],
    );
    const granted = (type: string) => privileges.filter((p) => p.privilege_type === type).map((p) => p.column_name).sort();
    const wantInsert = [...CONTRACT_INSERT, ...fields.map((f) => f.column_name)].sort();
    const wantUpdate = [...CONTRACT_UPDATE, ...fields.filter((f) => f.updatable).map((f) => f.column_name)].sort();
    if (JSON.stringify(granted("INSERT")) !== JSON.stringify(wantInsert)) {
      out.push(`${o.table_name}: prisma_app INSERT on ${granted("INSERT").join(",")}, the registry says ${wantInsert.join(",")}`);
    }
    if (JSON.stringify(granted("UPDATE")) !== JSON.stringify(wantUpdate)) {
      out.push(`${o.table_name}: prisma_app UPDATE on ${granted("UPDATE").join(",")}, the registry says ${wantUpdate.join(",")}`);
    }
  }
  return out;
}

describe("the framework's registry: one source (D66, PR 5b)", () => {
  it("the generated constants are exactly the registry's rows", async () => {
    const registry = await readRegistry(db);
    expect(registry.objects.length).toBeGreaterThan(0);
    expect([...MDF_OBJECTS]).toEqual(registry.objects);
    expect([...MDF_FIELDS]).toEqual(registry.fields);
  });

  it("the generated file is byte for byte what the script writes today", async () => {
    expect(readFileSync(GENERATED, "utf-8")).toBe(renderRegistry(await readRegistry(db)));
  });

  it("PR 5b registers the organization's four objects, as foundation, under ec.manage_org_structure (edit)", () => {
    expect(MDF_OBJECTS.map((o) => [o.code, o.kind, o.table, o.rbpKey, o.rbpAction, o.module])).toEqual([
      ["legal_entity", "foundation", "legal_entities", "ec.manage_org_structure", "edit", "ec"],
      ["business_unit", "foundation", "business_units", "ec.manage_org_structure", "edit", "ec"],
      ["location", "foundation", "locations", "ec.manage_org_structure", "edit", "ec"],
      ["department", "foundation", "departments", "ec.manage_org_structure", "edit", "ec"],
      // D66 (PR 5c): the event reasons, under their own key.
      ["event_reason", "foundation", "event_reasons", "ec.manage_event_reasons", "edit", "ec"],
    ]);
  });

  it("no field takes a contract column's or a fixed CSV column's name: a row's code, status or validity cannot be overwritten by a field", () => {
    const reserved = new Set([...CONTRACT, ...MDF_CSV_FIXED_COLUMNS, "labels", "fields"]);
    expect(MDF_FIELDS.filter((f) => reserved.has(f.code) || reserved.has(f.column)).map((f) => `${f.object}.${f.code}`)).toEqual([]);
  });
});

describe("the registry and information_schema agree, in both directions (D66, PR 5b)", () => {
  it("every column of a foundation table is a contract column or a field, with its type, nullability and privileges", async () => {
    expect(await drift(db)).toEqual([]);
  });

  it("negative control: a column added without the registry, or a grant beyond it, is reported", async () => {
    await db.query("BEGIN");
    try {
      await db.query("ALTER TABLE public.locations ADD COLUMN it_drift text");
      await db.query("GRANT UPDATE (code) ON public.departments TO prisma_app");
      await db.query("UPDATE public.mdf_fields SET base_required = false WHERE object_code = 'business_unit' AND field_code = 'legal_entity'");
      const found = await drift(db);
      expect(found).toContain("locations.it_drift: a column the registry does not list");
      expect(found.some((line) => line.startsWith("departments: prisma_app UPDATE on") && line.includes("code"))).toBe(true);
      expect(found).toContain("business_units.legal_entity_id: base_required false, nullable NO");
    } finally {
      await db.query("ROLLBACK");
    }
  });

  it("every picklist field is bound in picklist_field_bindings() to its picklist (D65's one list)", async () => {
    const { rows } = await db.query(
      `SELECT o.table_name, f.column_name, f.picklist_code
         FROM public.mdf_fields f JOIN public.mdf_objects o ON o.code = f.object_code
        WHERE f.data_type = 'picklist'
          AND NOT EXISTS (SELECT 1 FROM public.picklist_field_bindings() b
                          WHERE b.table_name = o.table_name AND b.column_name = f.column_name
                            AND b.picklist_code = f.picklist_code)`,
    );
    expect(rows).toEqual([]);
  });

  it("every foreign key into a foundation table is a field, a known external consumer or its labels table", async () => {
    // positions.department_id: positions have no status yet (Position Management, Phase 14), so they do not
    // hold a department in use; listed here so a new consumer cannot appear unnoticed.
    const EXCLUDED = ["positions.department_id"];
    const { rows } = await db.query<{ ref: string }>(
      `SELECT c.conrelid::regclass::text || '.' || a.attname AS ref
         FROM pg_constraint c
         JOIN public.mdf_objects o ON o.kind = 'foundation' AND c.confrelid = ('public.' || o.table_name)::regclass
         JOIN LATERAL unnest(c.conkey) k(attnum) ON true
         JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = k.attnum AND a.attname <> 'tenant_id'
        WHERE c.contype = 'f'
          AND c.conrelid <> ('public.' || o.labels_table)::regclass
          AND NOT EXISTS (SELECT 1 FROM public.mdf_fields f JOIN public.mdf_objects fo ON fo.code = f.object_code
                          WHERE f.data_type = 'object' AND f.ref_object_code = o.code
                            AND ('public.' || fo.table_name)::regclass = c.conrelid AND f.column_name = a.attname)
          AND NOT EXISTS (SELECT 1 FROM public.mdf_external_references() e
                          WHERE e.object_code = o.code AND ('public.' || e.table_name)::regclass = c.conrelid
                            AND e.column_name = a.attname)
        ORDER BY 1`,
    );
    expect(rows.map((r) => r.ref)).toEqual(EXCLUDED);
  });

  it("the registry itself has no writer: SELECT only, for authenticated and prisma_app", async () => {
    const { rows } = await db.query(
      `SELECT table_name, grantee, privilege_type FROM information_schema.role_table_grants
        WHERE table_schema = 'public' AND table_name IN ('mdf_objects', 'mdf_fields')
          AND grantee IN ('PUBLIC', 'anon', 'authenticated', 'prisma_app', 'service_role')
          AND privilege_type <> 'SELECT'`,
    );
    expect(rows).toEqual([]);
    const { rows: rls } = await db.query(
      "SELECT relname FROM pg_class WHERE relname IN ('mdf_objects', 'mdf_fields') AND NOT (relrowsecurity AND relforcerowsecurity)",
    );
    expect(rls).toEqual([]);
  });

  it("the three kinds exist, and a foundation row without its contract is refused by the registry's CHECK", async () => {
    await db.query("BEGIN");
    try {
      await db.query("SAVEPOINT s");
      await expect(
        db.query(
          `INSERT INTO public.mdf_objects (code, kind, table_name, module, label_key, sort_order)
           VALUES ('it_no_contract', 'foundation', 'it_no_contract', 'ec', 'it_no_contract', 99)`,
        ),
      ).rejects.toMatchObject({ code: "23514" });
      await db.query("ROLLBACK TO SAVEPOINT s");
      // An element carries no code, labels or transport (D61: employee data never travels).
      await expect(
        db.query(
          `INSERT INTO public.mdf_objects (code, kind, table_name, module, transportable, label_key, sort_order)
           VALUES ('it_element', 'element', 'ec_job_information', 'ec', true, 'it_element', 99)`,
        ),
      ).rejects.toMatchObject({ code: "23514" });
      await db.query("ROLLBACK TO SAVEPOINT s");
      await expect(
        db.query(
          `INSERT INTO public.mdf_objects (code, kind, table_name, module, label_key, sort_order)
           VALUES ('it_element', 'element', 'ec_job_information', 'ec', 'it_element', 99),
                  ('it_registered', 'registered', 'workflow_definitions', 'ec', 'it_registered', 99)`,
        ),
      ).resolves.toMatchObject({ rowCount: 2 });
    } finally {
      await db.query("ROLLBACK");
    }
  });
});
