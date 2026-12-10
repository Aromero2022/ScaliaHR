// D66 (Phase 11, PR 5e): reading a tenant's field configuration with the
// session's Supabase client under RLS, per request (React's cache(), never
// across requests, as D65's picklists): every member reads the published
// versions and their labels; a draft is read only with
// admin.manage_object_config (view or edit). A read that fails is logged with
// the request id and said: a form falls back to the platform's rules (the
// database still applies the published version), and a write refuses.
import "server-only";
import { cache } from "react";
import { z } from "zod";
import { safeError } from "@/lib/errors/safe-error";
import { messages } from "@/lib/i18n/es-MX";
import { createClient } from "@/lib/supabase/server";
import { MDF_CONFIGURABLE_CODES, baseConfig, configFrom, type MdfConfigurableCode, type ObjectConfig } from "./config";

const t = messages.mdfConfig.errors;

const fieldRow = z.object({
  field_code: z.string(),
  required: z.boolean(),
  visible: z.boolean(),
  sort_order: z.number().int(),
  label_es_mx: z.string().nullable(),
  label_en_us: z.string().nullable(),
});

const versionRow = z.object({
  id: z.string(),
  object_code: z.enum(MDF_CONFIGURABLE_CODES),
  version: z.number().int(),
  status: z.enum(["draft", "published", "retired"]),
  updated_at: z.string(),
  published_at: z.string().nullable(),
  mdf_field_config: z.array(fieldRow),
});
type VersionRow = z.infer<typeof versionRow>;

const VERSION_SELECT =
  "id, object_code, version, status, updated_at, published_at, mdf_field_config(field_code, required, visible, sort_order, label_es_mx, label_en_us)";

export interface PublishedConfigs {
  /** Each configurable object's configuration: its published version, or the platform's rules. */
  byObject: Readonly<Record<MdfConfigurableCode, ObjectConfig>>;
  /** The read failed (logged with the request id): every object has the platform's rules. */
  error: string | null;
}

function allBase(): Record<MdfConfigurableCode, ObjectConfig> {
  return Object.fromEntries(MDF_CONFIGURABLE_CODES.map((code) => [code, baseConfig(code)])) as Record<MdfConfigurableCode, ObjectConfig>;
}

/** The tenant's published configuration of every object, in one read per request. */
export const loadPublishedConfigs = cache(async (): Promise<PublishedConfigs> => {
  try {
    const supabase = await createClient();
    const { data, error } = await supabase.from("mdf_config_versions").select(VERSION_SELECT).eq("status", "published");
    if (error) throw error;
    const rows = z.array(versionRow).parse(data ?? []);
    const byObject = allBase();
    for (const row of rows) byObject[row.object_code] = configFrom(row.object_code, row.version, row.mdf_field_config);
    return { byObject, error: null };
  } catch (error) {
    return { byObject: allBase(), error: await safeError("mdf.config.read_published", error, t.readFailed) };
  }
});

/** One object's published configuration (or the platform's rules), with the read's error. */
export async function loadPublishedConfig(object: MdfConfigurableCode): Promise<{ config: ObjectConfig; error: string | null }> {
  const { byObject, error } = await loadPublishedConfigs();
  return { config: byObject[object], error };
}

export interface ConfigVersionView {
  id: string;
  version: number;
  /** To the microsecond, as the database wrote it: what a draft's write and its publishing compare. */
  updatedAt: string;
  publishedAt: string | null;
  config: ObjectConfig;
}

function versionView(row: VersionRow): ConfigVersionView {
  return {
    id: row.id,
    version: row.version,
    updatedAt: row.updated_at,
    publishedAt: row.published_at,
    config: configFrom(row.object_code, row.version, row.mdf_field_config),
  };
}

export interface ConfigOverview {
  /** Per object: the published version's number and the live draft's, when there is one. */
  byObject: Readonly<Record<MdfConfigurableCode, { published: number | null; draft: number | null }>>;
  error: string | null;
}

/** «Configurar objetos»'s list: the published version and the live draft of each object (drafts only with the key, by RLS). */
export const loadConfigOverview = cache(async (): Promise<ConfigOverview> => {
  const empty = Object.fromEntries(MDF_CONFIGURABLE_CODES.map((code) => [code, { published: null, draft: null }])) as Record<
    MdfConfigurableCode,
    { published: number | null; draft: number | null }
  >;
  try {
    const supabase = await createClient();
    const { data, error } = await supabase
      .from("mdf_config_versions")
      .select("object_code, version, status")
      .in("status", ["draft", "published"])
      .is("deleted_at", null);
    if (error) throw error;
    const rows = z.array(z.object({ object_code: z.enum(MDF_CONFIGURABLE_CODES), version: z.number().int(), status: z.enum(["draft", "published"]) })).parse(data ?? []);
    for (const row of rows) {
      const entry = empty[row.object_code];
      empty[row.object_code] = row.status === "draft" ? { ...entry, draft: row.version } : { ...entry, published: row.version };
    }
    return { byObject: empty, error: null };
  } catch (error) {
    return { byObject: empty, error: await safeError("mdf.config.read_overview", error, t.readFailed) };
  }
});

export interface ConfigEditorRead {
  published: ConfigVersionView | null;
  /** The live draft; null without one, or without the key to read it. */
  draft: ConfigVersionView | null;
  error: string | null;
}

/** One object's published version and live draft, for its editor. */
export const loadConfigEditor = cache(async (object: MdfConfigurableCode): Promise<ConfigEditorRead> => {
  try {
    const supabase = await createClient();
    const { data, error } = await supabase
      .from("mdf_config_versions")
      .select(VERSION_SELECT)
      .eq("object_code", object)
      .in("status", ["draft", "published"])
      .is("deleted_at", null);
    if (error) throw error;
    const rows = z.array(versionRow).parse(data ?? []);
    const published = rows.find((r) => r.status === "published");
    const draft = rows.find((r) => r.status === "draft");
    return { published: published ? versionView(published) : null, draft: draft ? versionView(draft) : null, error: null };
  } catch (error) {
    return { published: null, draft: null, error: await safeError("mdf.config.read_editor", error, t.readFailed) };
  }
});
