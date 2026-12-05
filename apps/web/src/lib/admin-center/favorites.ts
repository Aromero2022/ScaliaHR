// D61 (Phase 11, PR 1): the person's favorite tools, «My Favorites» in
// SuccessFactors' Admin Center. Read and written as the person, under the RLS
// of admin_tool_favorites (their own rows in their own tenant).
import "server-only";
import { queryErrorMessage } from "@/lib/errors/query-error";
import { messages } from "@/lib/i18n/es-MX";
import { createClient } from "@/lib/supabase/server";
import { ADMIN_TOOL_IDS, adminToolIdSchema, type AdminToolId } from "./tools";

type Supabase = Awaited<ReturnType<typeof createClient>>;

/** The ids of the person's favorites that the registry still has, or the section's error (D45). */
export async function loadFavoriteToolIds(): Promise<{ data: AdminToolId[]; error: null } | { data: null; error: string }> {
  const supabase = await createClient();
  // Only the registry's ids: rows written straight through the Data API with other ids (their own, under RLS) are
  // never read, so the read stays as small as the registry.
  const { data, error } = await supabase.from("admin_tool_favorites").select("tool_id").is("deleted_at", null).in("tool_id", [...ADMIN_TOOL_IDS]);
  const message = await queryErrorMessage("admin_center.favorites", error, messages.adminCenter.hub.favoritesLoadError);
  if (message) return { data: null, error: message };
  return {
    data: (data ?? []).flatMap(({ tool_id }) => {
      const parsed = adminToolIdSchema.safeParse(tool_id);
      return parsed.success ? [parsed.data] : [];
    }),
    error: null,
  };
}

/**
 * Marks or unmarks a tool for the person. The row is never deleted (D46):
 * unmarking sets deleted_at and marking again clears it on the same row. The
 * desired state, not a toggle, so the same request sent twice changes nothing.
 * Throws the PostgREST error; the action turns it into safeError.
 */
export async function setFavorite(
  supabase: Supabase,
  owner: { tenantId: string; userId: string },
  toolId: AdminToolId,
  favorite: boolean,
): Promise<void> {
  if (!favorite) {
    const { error } = await supabase
      .from("admin_tool_favorites")
      .update({ deleted_at: new Date().toISOString() })
      .eq("tenant_id", owner.tenantId)
      .eq("user_id", owner.userId)
      .eq("tool_id", toolId)
      .is("deleted_at", null);
    if (error) throw error;
    return;
  }

  const restore = async (): Promise<boolean> => {
    const { data, error } = await supabase
      .from("admin_tool_favorites")
      .update({ deleted_at: null })
      .eq("tenant_id", owner.tenantId)
      .eq("user_id", owner.userId)
      .eq("tool_id", toolId)
      .select("id");
    if (error) throw error;
    return (data ?? []).length > 0;
  };
  if (await restore()) return;
  const { error } = await supabase.from("admin_tool_favorites").insert({ tenant_id: owner.tenantId, user_id: owner.userId, tool_id: toolId });
  // 23505: the same person marked it at the same time in another tab; the row is there now.
  if (error?.code === "23505" && (await restore())) return;
  if (error) throw error;
}
