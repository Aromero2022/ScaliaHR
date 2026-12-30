"use server";

import { z } from "zod";
import { messages } from "@/lib/i18n/es-MX";
import { createClient } from "@/lib/supabase/server";
import { getClaims } from "@/lib/supabase/claims";
import { can } from "@/lib/authz/can";
import { isModuleEnabled } from "@/lib/tenant/module-enabled";
import { userIdSchema } from "@/lib/authz/user-id";
import { writeAuditLog } from "@/lib/audit/log";
import { safeError } from "@/lib/errors/safe-error";
import { isReferenceRefusal } from "@/lib/mdf/current";
import { limitWrite } from "@/lib/rate-limit";
import { currentUserOrError } from "@/lib/auth/current-user";

type ActionResult = { success: true } | { error: string };

// D59 (PR 7): no action here revalidates a path. A revalidation makes Next
// render the current page again in the action's response, and its router now
// and then left a segment of it without data and waited forever, so the
// transition that called the action never ended (the e2e's hang in the inbox).
// The dashboard takes a saved level into its own state; the page is dynamic, so
// the next visit reads fresh.

// D46: guid, not uuid. The seed's ids (e0000000-…, 5c000000-…, aa100000-…) are
// not RFC 4122, and z.uuid() refused them, so nothing could be saved on demo data.
const SelfAssessmentSchema = z.object({
  skillId: z.guid(),
  level: z.coerce.number().int().min(1).max(5),
}).strict();

const ManagerAssessmentSchema = z.object({
  userId: userIdSchema,
  skillId: z.guid(),
  level: z.coerce.number().int().min(1).max(5),
}).strict();

const skillCategory = z.string().trim().min(1).max(128).regex(/^[^\u0000-\u001f\u007f]*$/);

/** D65 (PR 4b): the database refused the category (not an active value of skill_category): said in Spanish, not logged. */
function categoryRefused(error: { message?: string }): string | null {
  return error.message === "picklist.code_not_offered" ? messages.picklistFields.invalidCode : null;
}

const CreateSkillSchema = z.object({
  code: z.string().min(1).max(50),
  name: z.string().min(1).max(200),
  description: z.string().max(1000).optional(),
  // D65 (PR 4b): a code of the skill_category picklist; zod checks its shape, the database that it is an active value.
  category: skillCategory,
}).strict();

const UpdateSkillSchema = z.object({
  skillId: z.guid(),
  name: z.string().min(1).max(200).optional(),
  description: z.string().max(1000).optional(),
  category: skillCategory.optional(),
  isActive: z.boolean().optional(),
}).strict();

const JobRoleSkillSchema = z.object({
  jobRoleId: z.guid(),
  skillId: z.guid(),
  requiredProficiencyLevel: z.coerce.number().int().min(1).max(5),
}).strict();

/** The actor of the action, or the message to return (D45: a failed read is not "No autenticado"). */
async function getAuthContext() {
  const claims = await getClaims();
  if (!claims?.tenantId) return "No autenticado";

  const { user, error } = await currentUserOrError();
  if (error) return error;
  if (!user) return "No autenticado";

  return { supabase: await createClient(), actorId: user.id, tenantId: claims.tenantId };
}

export async function updateSelfAssessment(
  input: unknown
): Promise<ActionResult> {
  const limited = await limitWrite();
  if (limited) return { error: limited };

  const parsed = SelfAssessmentSchema.safeParse(input);
  if (!parsed.success) return { error: parsed.error.issues[0].message };

  const ctx = await getAuthContext();
  if (typeof ctx === "string") return { error: ctx };

  const { supabase, actorId, tenantId } = ctx;
  const { skillId, level } = parsed.data;

  if (!(await isModuleEnabled(tenantId, "tih"))) return { error: messages.common.moduleInactive };

  const perm = await can(actorId, "tih.employee_skills", "edit");
  if (!perm.allowed) return { error: "Sin permiso para evaluar habilidades" };

  const { error } = await supabase.rpc("upsert_self_assessment", {
    p_skill_id: skillId,
    p_level: level,
  });

  if (error) return { error: await safeError("skills.updateSelfAssessment", error) };

  return { success: true };
}

export async function setManagerAssessment(
  input: unknown
): Promise<ActionResult> {
  const limited = await limitWrite();
  if (limited) return { error: limited };

  const parsed = ManagerAssessmentSchema.safeParse(input);
  if (!parsed.success) return { error: parsed.error.issues[0].message };

  const ctx = await getAuthContext();
  if (typeof ctx === "string") return { error: ctx };

  const { supabase, actorId, tenantId } = ctx;
  const { userId, skillId, level } = parsed.data;

  if (!(await isModuleEnabled(tenantId, "tih"))) return { error: messages.common.moduleInactive };

  const perm = await can(actorId, "tih.manager_assessment", "edit", userId);
  if (!perm.allowed) return { error: "Sin permiso para evaluar como manager" };

  const { error } = await supabase.rpc("set_manager_assessment", {
    p_user_id: userId,
    p_skill_id: skillId,
    p_level: level,
  });

  if (error) return { error: await safeError("skills.setManagerAssessment", error) };

  return { success: true };
}

export async function createSkill(input: unknown): Promise<ActionResult> {
  const limited = await limitWrite();
  if (limited) return { error: limited };

  const parsed = CreateSkillSchema.safeParse(input);
  if (!parsed.success) return { error: parsed.error.issues[0].message };

  const ctx = await getAuthContext();
  if (typeof ctx === "string") return { error: ctx };

  const { supabase, actorId, tenantId } = ctx;

  if (!(await isModuleEnabled(tenantId, "tih"))) return { error: messages.common.moduleInactive };

  const perm = await can(actorId, "tih.ontology", "edit");
  if (!perm.allowed) return { error: "Sin permiso para gestionar ontología" };

  const { data, error } = await supabase
    .from("skill_ontology")
    .insert({
      tenant_id: tenantId,
      code: parsed.data.code,
      name: parsed.data.name,
      description: parsed.data.description ?? null,
      category: parsed.data.category,
    })
    .select("id")
    .single();

  if (error) return { error: categoryRefused(error) ?? (await safeError("skills.createSkill", error)) };

  await writeAuditLog({
    tenantId: tenantId,
    actorId: actorId,
    action: "tih.ontology.create",
    entity: "skill_ontology",
    entityId: data.id,
    diff: { code: parsed.data.code, name: parsed.data.name, category: parsed.data.category },
  });

  return { success: true };
}

export async function updateSkill(input: unknown): Promise<ActionResult> {
  const limited = await limitWrite();
  if (limited) return { error: limited };

  const parsed = UpdateSkillSchema.safeParse(input);
  if (!parsed.success) return { error: parsed.error.issues[0].message };

  const ctx = await getAuthContext();
  if (typeof ctx === "string") return { error: ctx };

  const { supabase, actorId, tenantId } = ctx;

  if (!(await isModuleEnabled(tenantId, "tih"))) return { error: messages.common.moduleInactive };

  const perm = await can(actorId, "tih.ontology", "edit");
  if (!perm.allowed) return { error: "Sin permiso para gestionar ontología" };

  const { skillId, ...updates } = parsed.data;

  // maybeSingle: an unknown skill is "not found"; a failed read is not.
  const { data: before, error: beforeError } = await supabase
    .from("skill_ontology")
    .select("name, description, category, is_active")
    .eq("id", skillId)
    .eq("tenant_id", tenantId)
    .maybeSingle();

  if (beforeError) return { error: await safeError("skills.updateSkill_read", beforeError) };
  if (!before) return { error: "Habilidad no encontrada" };

  const payload: Record<string, unknown> = {};
  if (updates.name !== undefined) payload.name = updates.name;
  if (updates.description !== undefined) payload.description = updates.description;
  if (updates.category !== undefined) payload.category = updates.category;
  if (updates.isActive !== undefined) payload.is_active = updates.isActive;

  if (Object.keys(payload).length === 0) return { error: "Sin cambios" };

  const { error } = await supabase
    .from("skill_ontology")
    .update(payload)
    .eq("id", skillId)
    .eq("tenant_id", tenantId);

  if (error) return { error: categoryRefused(error) ?? (await safeError("skills.updateSkill", error)) };

  const diff: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(payload)) {
    const beforeKey = key as keyof typeof before;
    if (before[beforeKey] !== val) {
      diff[key] = { old: before[beforeKey], new: val };
    }
  }

  if (Object.keys(diff).length > 0) {
    await writeAuditLog({
      tenantId: tenantId,
      actorId: actorId,
      action: "tih.ontology.update",
      entity: "skill_ontology",
      entityId: skillId,
      diff,
    });
  }

  return { success: true };
}

export async function updateJobRoleSkill(
  input: unknown
): Promise<ActionResult> {
  const limited = await limitWrite();
  if (limited) return { error: limited };

  const parsed = JobRoleSkillSchema.safeParse(input);
  if (!parsed.success) return { error: parsed.error.issues[0].message };

  const ctx = await getAuthContext();
  if (typeof ctx === "string") return { error: ctx };

  const { supabase, actorId, tenantId } = ctx;

  if (!(await isModuleEnabled(tenantId, "tih"))) return { error: messages.common.moduleInactive };

  const perm = await can(actorId, "tih.job_requirements", "edit");
  if (!perm.allowed)
    return { error: "Sin permiso para gestionar requisitos de puesto" };

  const { jobRoleId, skillId, requiredProficiencyLevel } = parsed.data;

  const { data: existing, error: existingError } = await supabase
    .from("job_role_skills")
    .select("required_proficiency_level")
    .eq("tenant_id", tenantId)
    .eq("job_role_id", jobRoleId)
    .eq("skill_id", skillId)
    .maybeSingle();
  // The old level goes to the audit diff; without it the change is not saved.
  if (existingError) return { error: await safeError("skills.updateJobRoleSkill_read", existingError) };

  const oldLevel = existing?.required_proficiency_level ?? null;

  // D66 (PR 5d): a new requirement names an active job role valid today (job_role_skills_mdf_references).
  // An existing one changes only its level, which is not checked again (as D65): an upsert would fire the
  // INSERT check even when it ends in an update, so the two writes stay apart.
  let error: { code?: string; message: string } | null;
  if (existing) {
    const updated = await supabase
      .from("job_role_skills")
      .update({ required_proficiency_level: requiredProficiencyLevel })
      .eq("tenant_id", tenantId)
      .eq("job_role_id", jobRoleId)
      .eq("skill_id", skillId);
    error = updated.error;
  } else {
    const inserted = await supabase.from("job_role_skills").insert({
      tenant_id: tenantId,
      job_role_id: jobRoleId,
      skill_id: skillId,
      required_proficiency_level: requiredProficiencyLevel,
    });
    error = inserted.error;
  }

  if (isReferenceRefusal(error)) return { error: await safeError("skills.updateJobRoleSkill.reference", error, messages.mdf.referenceNotCurrent) };
  if (error) return { error: await safeError("skills.updateJobRoleSkill", error) };

  await writeAuditLog({
    tenantId: tenantId,
    actorId: actorId,
    action: "tih.job_requirements.upsert",
    entity: "job_role_skills",
    entityId: `${jobRoleId}:${skillId}`,
    diff: { old_level: oldLevel, new_level: requiredProficiencyLevel },
  });

  return { success: true };
}
