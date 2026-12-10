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

/**
 * The columns every foundation table has besides its fields (D66, «The contract»). «code» and «name» stand for
 * the object's code_column and name_column in the registry (PR 5d: family_code, role_code, job_code; title).
 */
const CONTRACT = ["id", "tenant_id", "code", "name", "status", "effective_start", "effective_end", "created_at", "updated_at", "updated_by"];
/** The contract columns prisma_app may set on INSERT; the rest are the database's. */
const CONTRACT_INSERT = ["tenant_id", "code", "name", "status", "effective_start", "effective_end"];
/** The contract columns prisma_app may change; never id, tenant_id, code, name (the es-MX label's mirror) or the stamps. */
const CONTRACT_UPDATE = ["status", "effective_start", "effective_end"];

/** D66 (PR 5e): the columns every EC element has besides its fields: the person, the effective dating and the stamps. */
const ELEMENT_CONTRACT = ["id", "tenant_id", "user_id", "start_date", "end_date", "sequence", "created_at", "updated_at"];
/**
 * D66 (PR 5e): the element columns the closed list of types cannot describe (the user's answer of 2026-12-10): a
 * position (positions stay out of the framework), a user, a database enum. They keep the platform's rules and have
 * no field configuration until Position Management (Phase 14).
 */
const ELEMENT_PLATFORM: Record<string, string[]> = {
  ec_job_information: ["position_id", "manager_id"],
  ec_compensation: ["frequency"],
  ec_personal_information: [],
};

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
  // D66 (PR 5f): a workflow's code (event_reasons.workflow_code).
  workflow: ["text"],
};

type Drift = string[];

/** A contract list with «code» and «name» as the object's own columns. */
function contractOf(list: string[], o: { code_column: string; name_column: string }): string[] {
  return list.map((c) => (c === "code" ? o.code_column : c === "name" ? o.name_column : c));
}

/**
 * Every difference between the registry and the database for the foundation
 * objects, as readable lines; [] when they agree. Run inside the caller's
 * transaction, so the negative control can alter a table and roll back.
 */
async function drift(client: pg.Client): Promise<Drift> {
  const out: Drift = [];
  const { rows: objects } = await client.query<{ code: string; table_name: string; labels_table: string; code_column: string; name_column: string }>(
    "SELECT code, table_name, labels_table, code_column, name_column FROM public.mdf_objects WHERE kind = 'foundation' ORDER BY code",
  );
  for (const o of objects) {
    const contract = contractOf(CONTRACT, o);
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
      if (contract.includes(c.column_name)) continue;
      const f = fieldOf.get(c.column_name);
      if (!f) {
        out.push(`${o.table_name}.${c.column_name}: a column the registry does not list`);
        continue;
      }
      if (!SQL_TYPE[f.data_type].includes(c.data_type)) out.push(`${o.table_name}.${c.column_name}: ${f.data_type} in the registry, ${c.data_type} in the table`);
      if (f.base_required !== (c.is_nullable === "NO")) out.push(`${o.table_name}.${c.column_name}: base_required ${f.base_required}, nullable ${c.is_nullable}`);
    }
    const present = new Set(columns.map((c) => c.column_name));
    for (const name of contract) if (!present.has(name)) out.push(`${o.table_name}.${name}: a contract column the table lacks`);
    for (const f of fields) if (!present.has(f.column_name)) out.push(`${o.table_name}.${f.column_name}: a registry field the table lacks`);

    // prisma_app's column privileges are exactly the registry's: every field insertable,
    // the updatable ones updatable, and nothing else.
    const { rows: privileges } = await client.query<{ column_name: string; privilege_type: string }>(
      `SELECT column_name, privilege_type FROM information_schema.column_privileges
        WHERE table_schema = 'public' AND table_name = $1 AND grantee = 'prisma_app' AND privilege_type IN ('INSERT', 'UPDATE')`,
      [o.table_name],
    );
    const granted = (type: string) => privileges.filter((p) => p.privilege_type === type).map((p) => p.column_name).sort();
    const wantInsert = [...contractOf(CONTRACT_INSERT, o), ...fields.map((f) => f.column_name)].sort();
    const wantUpdate = [...contractOf(CONTRACT_UPDATE, o), ...fields.filter((f) => f.updatable).map((f) => f.column_name)].sort();
    if (JSON.stringify(granted("INSERT")) !== JSON.stringify(wantInsert)) {
      out.push(`${o.table_name}: prisma_app INSERT on ${granted("INSERT").join(",")}, the registry says ${wantInsert.join(",")}`);
    }
    if (JSON.stringify(granted("UPDATE")) !== JSON.stringify(wantUpdate)) {
      out.push(`${o.table_name}: prisma_app UPDATE on ${granted("UPDATE").join(",")}, the registry says ${wantUpdate.join(",")}`);
    }
  }
  return out;
}

/**
 * D66 (PR 5e): every difference between the registry and the database for the EC elements; [] when they agree. A
 * column the table requires (NOT NULL) is base_required; base_required may also mark a nullable column the platform's
 * forms require (country, the event reason). A code reference stores a code (text), not an id.
 */
async function elementDrift(client: pg.Client): Promise<Drift> {
  const out: Drift = [];
  const { rows: objects } = await client.query<{ code: string; table_name: string }>(
    "SELECT code, table_name FROM public.mdf_objects WHERE kind = 'element' ORDER BY code",
  );
  for (const o of objects) {
    const platform = ELEMENT_PLATFORM[o.table_name];
    if (!platform) {
      out.push(`${o.table_name}: an element without its platform list in this test`);
      continue;
    }
    const { rows: columns } = await client.query<{ column_name: string; data_type: string; is_nullable: string }>(
      "SELECT column_name, data_type, is_nullable FROM information_schema.columns WHERE table_schema = 'public' AND table_name = $1",
      [o.table_name],
    );
    const { rows: fields } = await client.query<{ column_name: string; data_type: string; base_required: boolean; code_reference: boolean }>(
      "SELECT column_name, data_type, base_required, code_reference FROM public.mdf_fields WHERE object_code = $1",
      [o.code],
    );
    const fieldOf = new Map(fields.map((f) => [f.column_name, f]));
    for (const c of columns) {
      if (ELEMENT_CONTRACT.includes(c.column_name) || platform.includes(c.column_name)) continue;
      const f = fieldOf.get(c.column_name);
      if (!f) {
        out.push(`${o.table_name}.${c.column_name}: a column the registry does not list`);
        continue;
      }
      const types = f.code_reference ? ["text"] : SQL_TYPE[f.data_type];
      if (!types.includes(c.data_type)) out.push(`${o.table_name}.${c.column_name}: ${f.data_type} in the registry, ${c.data_type} in the table`);
      if (c.is_nullable === "NO" && !f.base_required) out.push(`${o.table_name}.${c.column_name}: NOT NULL but not base_required`);
    }
    const present = new Set(columns.map((c) => c.column_name));
    for (const name of [...ELEMENT_CONTRACT, ...platform]) if (!present.has(name)) out.push(`${o.table_name}.${name}: a contract or platform column the table lacks`);
    for (const f of fields) {
      if (!present.has(f.column_name)) out.push(`${o.table_name}.${f.column_name}: a registry field the table lacks`);
      if (platform.includes(f.column_name)) out.push(`${o.table_name}.${f.column_name}: a platform column the registry lists`);
    }
  }
  return out;
}

/** Every foreign key into a foundation table that is not a field, a known external consumer or its labels table. */
async function unlistedReferences(client: pg.Client): Promise<string[]> {
  const { rows } = await client.query<{ ref: string }>(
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
  return rows.map((r) => r.ref);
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

  it("the registry lists the foundation objects, each under its key at edit: PR 5b's four, 5c's event reasons and 5d's job structures", () => {
    expect(MDF_OBJECTS.map((o) => [o.code, o.kind, o.table, o.rbpKey, o.rbpAction, o.module])).toEqual([
      ["legal_entity", "foundation", "legal_entities", "ec.manage_org_structure", "edit", "ec"],
      ["business_unit", "foundation", "business_units", "ec.manage_org_structure", "edit", "ec"],
      ["location", "foundation", "locations", "ec.manage_org_structure", "edit", "ec"],
      ["department", "foundation", "departments", "ec.manage_org_structure", "edit", "ec"],
      // D66 (PR 5c): the event reasons, under their own key.
      ["event_reason", "foundation", "event_reasons", "ec.manage_event_reasons", "edit", "ec"],
      // D66 (PR 5d): the job structures, under their own key; positions stay out (Phase 14).
      ["job_family", "foundation", "job_families", "ec.manage_job_structure", "edit", "ec"],
      ["job_role", "foundation", "job_roles", "ec.manage_job_structure", "edit", "ec"],
      ["job_classification", "foundation", "job_classifications", "ec.manage_job_structure", "edit", "ec"],
      // D66 (PR 5e): the three elements of Employee Central, with no key of the framework (it never writes their records).
      ["ec_job_information", "element", "ec_job_information", null, null, "ec"],
      ["ec_compensation", "element", "ec_compensation", null, null, "ec"],
      ["ec_personal_information", "element", "ec_personal_information", null, null, "ec"],
    ]);
  });

  it("no field takes a contract column's or a fixed CSV column's name: a row's code, status or validity cannot be overwritten by a field", () => {
    const reserved = new Set([
      ...CONTRACT,
      ...MDF_OBJECTS.flatMap((o) => [o.codeColumn, o.nameColumn]),
      ...MDF_CSV_FIXED_COLUMNS,
      "labels",
      "fields",
    ]);
    expect(MDF_FIELDS.filter((f) => reserved.has(f.code) || reserved.has(f.column)).map((f) => `${f.object}.${f.code}`)).toEqual([]);
  });
});

describe("the registry and information_schema agree, in both directions (D66, PR 5b)", () => {
  it("every column of a foundation table is a contract column or a field, with its type, nullability and privileges", async () => {
    expect(await drift(db)).toEqual([]);
  });

  it("every column of an EC element is a contract column, a platform column or a field, with its type and nullability (PR 5e)", async () => {
    expect(await elementDrift(db)).toEqual([]);
  });

  it("negative control (PR 5e): an element column added without the registry, or a NOT NULL field not base_required, is reported", async () => {
    await db.query("BEGIN");
    try {
      await db.query("ALTER TABLE public.ec_compensation ADD COLUMN it_drift text");
      await db.query("UPDATE public.mdf_fields SET base_required = false WHERE object_code = 'ec_job_information' AND field_code = 'job_title'");
      const found = await elementDrift(db);
      expect(found).toContain("ec_compensation.it_drift: a column the registry does not list");
      expect(found).toContain("ec_job_information.job_title: NOT NULL but not base_required");
    } finally {
      await db.query("ROLLBACK");
    }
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

  it("picklist_field_bindings() is the registry's data (PR 5e) and still says what it said before: the 13 bindings of PR 5c", async () => {
    // Since PR 5e the function reads mdf_fields, so a check against mdf_fields would be circular: the rows are frozen
    // here as 20261216000400 wrote them, and the migration of PR 5e compares them the same way.
    const { rows } = await db.query(
      `SELECT table_name, column_name, target_kind, picklist_code, object_code, legacy_picklist_code
         FROM public.picklist_field_bindings() ORDER BY table_name, column_name`,
    );
    expect(rows.map((r) => Object.values(r))).toEqual([
      ["ec_compensation", "currency", "picklist", "currency", null, "currency"],
      ["ec_compensation", "event_reason", "object", null, "event_reason", null],
      ["ec_compensation", "pay_group", "picklist", "pay_group", null, "pay_group"],
      ["ec_job_information", "event_reason", "object", null, "event_reason", null],
      ["ec_personal_information", "country", "picklist", "country", null, "country"],
      ["ec_personal_information", "event_reason", "object", null, "event_reason", null],
      ["ec_personal_information", "gender", "picklist", "gender", null, "gender"],
      ["ec_personal_information", "marital_status", "picklist", "marital_status", null, "marital_status"],
      ["ec_personal_information", "nationality", "picklist", "country", null, "nationality_legacy"],
      ["event_reasons", "event", "picklist", "ec_event", null, null],
      ["legal_entities", "country", "picklist", "country", null, "country"],
      ["locations", "country", "picklist", "country", null, "country"],
      ["skill_ontology", "category", "picklist", "skill_category", null, "skill_category"],
    ]);
  });

  it("a registry row changes the bindings (PR 5e): a new picklist field is bound at once; code_reference and legacy_picklist_code keep their pairs", async () => {
    await db.query("BEGIN");
    try {
      await db.query("UPDATE public.mdf_fields SET data_type = 'picklist', picklist_code = 'country' WHERE object_code = 'ec_personal_information' AND field_code = 'city'");
      const { rows } = await db.query(
        "SELECT picklist_code FROM public.picklist_field_bindings() WHERE table_name = 'ec_personal_information' AND column_name = 'city'",
      );
      expect(rows).toEqual([{ picklist_code: "country" }]);
      await db.query("SAVEPOINT s");
      await expect(
        db.query("UPDATE public.mdf_fields SET code_reference = true WHERE object_code = 'ec_compensation' AND field_code = 'currency'"),
      ).rejects.toMatchObject({ code: "23514", constraint: "mdf_fields_code_reference_object" });
      await db.query("ROLLBACK TO SAVEPOINT s");
      await expect(
        db.query("UPDATE public.mdf_fields SET legacy_picklist_code = 'country' WHERE object_code = 'ec_job_information' AND field_code = 'job_title'"),
      ).rejects.toMatchObject({ code: "23514", constraint: "mdf_fields_legacy_picklist" });
    } finally {
      await db.query("ROLLBACK");
    }
  });

  it("every foreign key into a foundation table is a field, a known external consumer or its labels table", async () => {
    // positions.department_id and positions.job_classification_id: positions have no status yet (Position
    // Management, Phase 14), so they do not hold a record in use. job_informations.job_classification_id: the
    // legacy job table, closed to anon and authenticated (D47) and written or read by no code of the app. Listed here so a new consumer
    // cannot appear unnoticed.
    const EXCLUDED = ["job_informations.job_classification_id", "positions.department_id", "positions.job_classification_id"];
    expect(await unlistedReferences(db)).toEqual(EXCLUDED);
  });

  it("negative control: a dynamic-group criterion on a job structure, without its line in mdf_external_references(), is reported", async () => {
    // The rule of use covers criteria by this test: none names a job structure today, and one cannot arrive unnoticed.
    await db.query("BEGIN");
    try {
      await db.query("ALTER TABLE public.permission_group_criteria ADD COLUMN it_job_role_id uuid REFERENCES public.job_roles (id)");
      expect(await unlistedReferences(db)).toContain("permission_group_criteria.it_job_role_id");
    } finally {
      await db.query("ROLLBACK");
    }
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
           VALUES ('it_element', 'element', 'it_element', 'ec', true, 'it_element', 99)`,
        ),
      ).rejects.toMatchObject({ code: "23514" });
      await db.query("ROLLBACK TO SAVEPOINT s");
      await expect(
        db.query(
          `INSERT INTO public.mdf_objects (code, kind, table_name, module, label_key, sort_order)
           VALUES ('it_element', 'element', 'it_element', 'ec', 'it_element', 99),
                  ('it_registered', 'registered', 'workflow_definitions', 'ec', 'it_registered', 99)`,
        ),
      ).resolves.toMatchObject({ rowCount: 2 });
    } finally {
      await db.query("ROLLBACK");
    }
  });
});
