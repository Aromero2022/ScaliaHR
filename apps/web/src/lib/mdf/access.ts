// D66 (Phase 11 PR 5c): who reads and who writes a foundation object's
// records, for the pages of «Gestionar datos» and the CSV export. The object's
// key (the registry's rbp_key) at view or at the registry's action (edit)
// reads them; at that action writes them (the database asks the same: RLS and
// mdf_records_in_use). canMany reads the request's permission context once
// per action.
import "server-only";
import { canMany } from "@/lib/authz/can";
import { mdfObject, type MdfObjectCode } from "./registry";

export interface MdfObjectAccess {
  /** The key at view or at the registry's action. */
  read: boolean;
  /** The key at the registry's action; writing also asks AAL2 (the page, the action and RLS). */
  write: boolean;
}

export async function mdfObjectsAccess(userId: string, objects: readonly MdfObjectCode[]): Promise<Map<MdfObjectCode, MdfObjectAccess>> {
  const actions = [...new Set(objects.map((object) => mdfObject(object).rbpAction))];
  const keysAt = (action: string) => [...new Set(objects.filter((o) => mdfObject(o).rbpAction === action).map((o) => mdfObject(o).rbpKey))];
  const [view, ...byAction] = await Promise.all([
    canMany(userId, [...new Set(objects.map((object) => mdfObject(object).rbpKey))], "view"),
    ...actions.map((action) => canMany(userId, keysAt(action), action)),
  ]);
  const granted = new Map(actions.map((action, i) => [action, byAction[i]]));
  return new Map(
    objects.map((object) => {
      const o = mdfObject(object);
      const write = granted.get(o.rbpAction)?.get(o.rbpKey)?.allowed === true;
      return [object, { read: write || view.get(o.rbpKey)?.allowed === true, write }];
    }),
  );
}

export async function mdfObjectAccess(userId: string, object: MdfObjectCode): Promise<MdfObjectAccess> {
  return (await mdfObjectsAccess(userId, [object])).get(object) ?? { read: false, write: false };
}
