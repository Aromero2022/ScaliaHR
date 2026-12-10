import { describe, expect, it, vi } from "vitest";

// The schemas only: the module's reads and writes need a request and a database (workflow-config.test.ts).
vi.mock("@/lib/supabase/server", () => ({ createClient: vi.fn() }));
vi.mock("@/lib/db/tenant-client", () => ({ prisma: {}, Prisma: { PrismaClientKnownRequestError: class {} } }));

const { ASSIGNEE_TYPES, AddParticipant, AssigneeTarget, CreateWorkflow, DraftRef, MoveStep, PARTICIPANT_ROLES, SaveStep, UpdateDetails, WORKFLOW_OBJECT_TYPES, inputError } =
  await import("@/lib/workflows/config");
const { ENUM_LABELS, messages } = await import("@/lib/i18n/es-MX");
const { ASSIGNEE_TYPE_OPTIONS } = await import("@/components/workflows/assignee-fields");

/**
 * D59 (PR 6): the configuration's zod schemas take what the tables' CHECK
 * constraints take, and nothing else (D31). A field's own message reaches
 * the user; anything else is the generic one.
 */

const t = messages.workflowConfig;
const ID = "4f1c2d3e-5a6b-4c7d-8e9f-0a1b2c3d4e5f";
const SEEN = "2026-12-01T01:47:58.123456+00:00";

describe("workflow configuration schemas (D59, PR 6)", () => {
  it("a code follows the table's regex", () => {
    for (const ok of ["ab", "alta", "alta_v2", "a-b", `a${"b".repeat(62)}`]) {
      expect(CreateWorkflow.safeParse({ code: ok, name: "X", objectType: "ec_job_information" }).success, ok).toBe(true);
    }
    for (const bad of ["a", "Alta", "1alta", "alta personal", "álta", `a${"b".repeat(63)}`, ""]) {
      const parsed = CreateWorkflow.safeParse({ code: bad, name: "X", objectType: "ec_job_information" });
      expect(parsed.success, bad).toBe(false);
      if (!parsed.success) expect(inputError(parsed.error)).toBe(t.validation.code);
    }
  });

  it("an object type is one of the closed list (D66, PR 5f), the app's registry of request types", () => {
    expect([...WORKFLOW_OBJECT_TYPES].sort()).toEqual(Object.keys(messages.workflowRequestTypes).sort());
    for (const ok of WORKFLOW_OBJECT_TYPES) {
      expect(CreateWorkflow.safeParse({ code: "alta", name: "X", objectType: ok }).success, ok).toBe(true);
    }
    for (const bad of ["alta", "obj_libre", "EC_JOB_INFORMATION", " ec_job_information ", ""]) {
      const parsed = CreateWorkflow.safeParse({ code: "alta", name: "X", objectType: bad });
      expect(parsed.success, bad).toBe(false);
      if (!parsed.success) expect(inputError(parsed.error)).toBe(t.validation.objectType);
    }
  });

  it("a name has 1 to 200 characters once trimmed; a description up to 2000, empty meaning none", () => {
    expect(UpdateDetails.safeParse({ definitionId: ID, updatedAt: SEEN, name: "   ", description: "" }).success).toBe(false);
    expect(UpdateDetails.safeParse({ definitionId: ID, updatedAt: SEEN, name: "x".repeat(201), description: "" }).success).toBe(false);
    expect(UpdateDetails.safeParse({ definitionId: ID, updatedAt: SEEN, name: "x".repeat(200), description: "d".repeat(2001) }).success).toBe(false);
    const parsed = UpdateDetails.parse({ definitionId: ID, updatedAt: SEEN, name: "  Alta  ", description: "   " });
    expect(parsed).toEqual({ definitionId: ID, updatedAt: SEEN, name: "Alta", description: null });
  });

  it("the reviewed version is the database's timestamp, nothing else", () => {
    for (const ok of [SEEN, "2026-12-01T01:47:58+00:00", "2026-12-01 01:47:58.1+00", "2026-12-01T01:47:58.123456Z"]) {
      expect(DraftRef.safeParse({ definitionId: ID, updatedAt: ok }).success, ok).toBe(true);
    }
    for (const bad of ["", "ayer", "2026-12-01", "2026-12-01T01:47:58", "2026-12-01T01:47:58.1234567+00:00"]) {
      expect(DraftRef.safeParse({ definitionId: ID, updatedAt: bad }).success, bad).toBe(false);
    }
  });

  it("names exactly the target each assignee type needs", () => {
    const ok = [
      { assigneeType: "direct_manager" },
      { assigneeType: "second_manager" },
      { assigneeType: "rbp_role", roleId: ID },
      { assigneeType: "dynamic_group", groupId: ID },
      { assigneeType: "person", userId: ID },
    ];
    for (const target of ok) expect(AssigneeTarget.safeParse(target).success, JSON.stringify(target)).toBe(true);
    const bad = [
      { assigneeType: "direct_manager", userId: ID },
      { assigneeType: "rbp_role" },
      { assigneeType: "rbp_role", roleId: ID, groupId: ID },
      { assigneeType: "dynamic_group", roleId: ID },
      { assigneeType: "person", userId: "no-es-un-id" },
      { assigneeType: "nadie" },
    ];
    for (const target of bad) expect(AssigneeTarget.safeParse(target).success, JSON.stringify(target)).toBe(false);
  });

  it("refuses keys it does not know, and ids that are not guids (D46)", () => {
    expect(DraftRef.safeParse({ definitionId: ID, updatedAt: SEEN, status: "published" }).success).toBe(false);
    expect(SaveStep.safeParse({ definitionId: ID, updatedAt: SEEN, target: { assigneeType: "direct_manager" }, position: 1 }).success).toBe(false);
    expect(MoveStep.safeParse({ definitionId: ID, updatedAt: SEEN, stepId: ID, direction: "left" }).success).toBe(false);
    expect(AddParticipant.safeParse({ definitionId: ID, updatedAt: SEEN, stepId: ID, participantRole: "approver", target: { assigneeType: "direct_manager" } }).success).toBe(false);
    expect(DraftRef.safeParse({ definitionId: "1", updatedAt: SEEN }).success).toBe(false);
  });

  it("the client's assignee types, the server's and their labels are the same list (the enum of the database)", () => {
    expect([...ASSIGNEE_TYPE_OPTIONS]).toEqual([...ASSIGNEE_TYPES]);
    expect(Object.keys(ENUM_LABELS.workflow_assignee_type)).toEqual([...ASSIGNEE_TYPES]);
    expect(Object.keys(ENUM_LABELS.workflow_participant_role)).toEqual([...PARTICIPANT_ROLES]);
  });

  it("a move goes up or down, and a participant is a contributor or a CC", () => {
    for (const direction of ["up", "down"]) expect(MoveStep.safeParse({ definitionId: ID, updatedAt: SEEN, stepId: ID, direction }).success).toBe(true);
    for (const participantRole of ["contributor", "cc"]) {
      expect(AddParticipant.safeParse({ definitionId: ID, updatedAt: SEEN, stepId: ID, participantRole, target: { assigneeType: "direct_manager" } }).success).toBe(true);
    }
  });

  it("a message that is not a field's own becomes the generic one", () => {
    const parsed = DraftRef.safeParse({ definitionId: "1", updatedAt: SEEN });
    expect(parsed.success).toBe(false);
    if (!parsed.success) expect(inputError(parsed.error)).toBe(t.invalidInput);
  });
});
