import { readFileSync } from "node:fs";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import pg from "pg";
import { integrationEnv } from "./helpers/env";
import { readBindings, renderBindings } from "../../../../scripts/gen-picklist-bindings.mjs";
import { PICKLIST_FIELD_BINDINGS } from "@/lib/picklists/bindings.generated";
import { EC_PICKLIST_CODES, ecFieldOfColumn, legacyPicklistOf, objectOf, picklistOf } from "@/lib/picklists/bindings";

/**
 * D65 (Phase 11, PR 4c, point 4c): the field → picklist mapping has one
 * source, public.picklist_field_bindings(). The app reads the constant the
 * script generates from it; this test fails when the two differ (a migration
 * changed the function and nobody ran the script, or someone edited the file).
 */

const env = integrationEnv();
const db = new pg.Client({ connectionString: env.dbUrl });
await db.connect();

afterAll(async () => {
  await db.end();
});

const GENERATED = path.resolve(__dirname, "../../src/lib/picklists/bindings.generated.ts");

describe("picklist field bindings: one source (D65, PR 4c)", () => {
  it("the generated constant is exactly what the database's function lists", async () => {
    const rows = await readBindings(db);
    expect(rows.length).toBeGreaterThan(0);
    expect([...PICKLIST_FIELD_BINDINGS]).toEqual(rows);
  });

  it("the generated file is byte for byte what the script writes today", async () => {
    expect(readFileSync(GENERATED, "utf-8")).toBe(renderBindings(await readBindings(db)));
  });

  it("the helpers answer from the constant: nationality stores a country code, its legacy texts live apart", () => {
    expect(picklistOf("ec_personal_information", "nationality")).toBe("country");
    expect(legacyPicklistOf("ec_personal_information", "nationality")).toBe("nationality_legacy");
    expect(picklistOf("ec_compensation", "currency")).toBe("currency");
    expect(ecFieldOfColumn("marital_status")).toBe("maritalStatus");
    expect(ecFieldOfColumn("job_title")).toBeNull();
    // Every list the EC forms load is a picklist (or the legacy list) of some EC column, and the other way round, once each.
    const ec = PICKLIST_FIELD_BINDINGS.filter((b) => b.table.startsWith("ec_")).flatMap((b) =>
      b.kind === "picklist" ? [b.picklist, b.legacyPicklist] : [],
    );
    expect(new Set(EC_PICKLIST_CODES)).toEqual(new Set(ec));
    expect(EC_PICKLIST_CODES).toHaveLength(new Set(ec).size);
    expect(EC_PICKLIST_CODES).toContain("nationality_legacy");
  });

  it("the three event_reason columns point at the object «Motivo del evento», not at a picklist (D66, PR 5c)", () => {
    expect(objectOf("ec_job_information", "event_reason")).toBe("event_reason");
    expect(objectOf("ec_compensation", "event_reason")).toBe("event_reason");
    expect(objectOf("ec_personal_information", "event_reason")).toBe("event_reason");
    expect(EC_PICKLIST_CODES).not.toContain("event_reason");
    expect(ecFieldOfColumn("event_reason")).toBe("eventReason");
    // A reason's event is a code of the closed system picklist ec_event, with no legacy list.
    expect(picklistOf("event_reasons", "event")).toBe("ec_event");
    expect(legacyPicklistOf("event_reasons", "event")).toBeNull();
  });
});
