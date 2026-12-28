import "server-only";
import { z } from "zod";
import { prisma } from "@/lib/db/tenant-client";
import { CONTRAST_MODES, THEME_MODES } from "@/lib/theme/tokens";
import { DENSITIES, FONT_SIZES, REDUCE_MODES, type DisplayPreferences } from "./display";

/** Every preference, each from its closed list: the form always sends them all, and «Restablecer» sends the defaults. */
export const DisplayPreferencesSchema = z
  .object({
    theme: z.enum(THEME_MODES),
    contrast: z.enum(CONTRAST_MODES),
    motion: z.enum(REDUCE_MODES),
    transparency: z.enum(REDUCE_MODES),
    fontSize: z.enum(FONT_SIZES),
    density: z.enum(DENSITIES),
  })
  .strict() satisfies z.ZodType<DisplayPreferences>;

/**
 * Saves the person's row, new or not, under the session's claims: the
 * database takes the tenant and the person from them, never from the caller,
 * and its policies accept no other row. Throws the database's error; the
 * caller turns it into a safe message (D27). They are read with the session's
 * person (lib/auth/current-user.ts).
 */
export async function saveDisplayPreferences(session: { authUserId: string; tenantId: string }, preferences: DisplayPreferences): Promise<void> {
  const claims = JSON.stringify({ sub: session.authUserId, tenant_id: session.tenantId, role: "authenticated" });
  const { theme, contrast, motion, transparency, fontSize, density } = preferences;
  await prisma.$transaction([
    prisma.$executeRaw`SELECT set_config('request.jwt.claims', ${claims}, true)`,
    prisma.$executeRaw`
      INSERT INTO public.user_display_preferences
        (tenant_id, user_id, theme_mode, contrast_mode, motion_mode, transparency_mode, font_size, density)
      VALUES (public.requesting_tenant_id(), public.current_app_user_id(),
              ${theme}, ${contrast}, ${motion}, ${transparency}, ${fontSize}, ${density})
      ON CONFLICT (tenant_id, user_id) DO UPDATE
      SET theme_mode = EXCLUDED.theme_mode, contrast_mode = EXCLUDED.contrast_mode,
          motion_mode = EXCLUDED.motion_mode, transparency_mode = EXCLUDED.transparency_mode,
          font_size = EXCLUDED.font_size, density = EXCLUDED.density`,
  ]);
}
