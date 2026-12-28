// D18, D40 (PR 7h-1, 7h-2): the stored row of «Apariencia», read and written as
// postgres on the local stack (support/local-stack.ts), so a scan can start
// from a choice without walking the form. The form itself is used, and its row
// read back, in display-preferences.spec.ts.
import { DEFAULT_DISPLAY_PREFERENCES, type DisplayPreferences } from "../../../src/lib/preferences/display";
import { withDb } from "./local-stack";

const DEMO_TENANT = "a0000000-0000-0000-0000-000000000001";

/** Leaves the person with these choices and the defaults for the rest; null leaves them without a row, as whoever never chose. */
export async function setStoredPreferences(userId: string, chosen: Partial<DisplayPreferences> | null): Promise<void> {
  await withDb(async (db) => {
    await db.query("DELETE FROM public.user_display_preferences WHERE tenant_id = $1 AND user_id = $2", [DEMO_TENANT, userId]);
    if (!chosen) return;
    const { theme, contrast, motion, transparency, fontSize, density } = { ...DEFAULT_DISPLAY_PREFERENCES, ...chosen };
    await db.query(
      `INSERT INTO public.user_display_preferences
         (tenant_id, user_id, theme_mode, contrast_mode, motion_mode, transparency_mode, font_size, density)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [DEMO_TENANT, userId, theme, contrast, motion, transparency, fontSize, density],
    );
  });
}

/** What the database holds for the person; null without a row. */
export async function storedPreferences(userId: string): Promise<DisplayPreferences | null> {
  return withDb(async (db) => {
    const { rows } = await db.query<DisplayPreferences>(
      `SELECT theme_mode AS theme, contrast_mode AS contrast, motion_mode AS motion, transparency_mode AS transparency,
              font_size AS "fontSize", density
       FROM public.user_display_preferences WHERE tenant_id = $1 AND user_id = $2`,
      [DEMO_TENANT, userId],
    );
    return rows[0] ?? null;
  });
}
