import { beforeEach, describe, expect, it, vi } from "vitest";
import { Prisma } from "@/lib/db/tenant-client";

/**
 * D18 (PR 7e-2a, an observation of PR 166): the status a failed write of «Tema» answers the upload route with. A
 * screen out of date is a 409 (and `stale`), the key, AAL2 or the session lost since the check a 403, a value the
 * database refuses a 422, and only the server's own fault a 500. write() keeps the Server Actions' result as it was:
 * the same text and `stale`, without the status.
 */

vi.mock("server-only", () => ({}));
const asSession = vi.fn();
vi.mock("@/lib/workflows/engine", () => ({ asSession: (...args: unknown[]) => asSession(...args) }));
vi.mock("@/lib/errors/safe-error", () => ({ safeError: async (_event: string, _error: unknown, text?: string) => text ?? "server" }));

const { write, writeWithStatus, ThemeRefusal, t } = await import("@/lib/theme/theme-write");

const scope = { userId: "u1", tenantId: "t1", aal: "aal2" as const };

/** A failure of $queryRaw as Prisma reports it: P2010 with the SQLSTATE and the database's message. */
const raw = (code: string, message: string) =>
  new Prisma.PrismaClientKnownRequestError(message, { code: "P2010", clientVersion: "test", meta: { code, message } });

beforeEach(() => {
  asSession.mockReset();
});

describe("writeWithStatus (D18, PR 7e-2a)", () => {
  it.each([
    ["the guard: another save", raw("P0001", "theme.draft_changed"), 409, t.draftChanged, true],
    ["the guard: no longer a draft", raw("P0001", "theme.not_draft"), 409, t.notDraft, true],
    ["the guard: the published version changed", raw("P0001", "theme.published_changed"), 409, t.publishedChanged, true],
    ["the guard: nothing published", raw("P0001", "theme.not_published"), 409, t.notPublished, true],
    ["a file another version now names", raw("P0001", "storage.file_in_use"), 409, t.draftChanged, true],
    ["another administrator's draft first", raw("23505", "duplicate key value violates unique constraint"), 409, t.draftExists, true],
    ["the key lost", raw("P0001", "theme.not_allowed"), 403, t.noPermission, false],
    ["AAL2 lost", raw("P0001", "theme.aal2_required"), 403, t.needsMfa, false],
    ["the session lost", raw("P0001", "theme.no_session"), 403, t.noSession, false],
    ["the policies", raw("42501", "new row violates row-level security policy"), 403, t.noPermission, false],
    ["a file not of the space", raw("23514", "theme.file_not_valid"), 422, t.fileNotValid, false],
    ["an identity column", raw("P0001", "theme.identity_frozen"), 422, t.invalidInput, false],
    ["a version that cannot be restored", raw("P0001", "theme.not_restorable"), 422, t.notRestorable, false],
    ["the primary color's contrast", raw("23514", 'violates check constraint "theme_versions_primary_contrast"'), 422, t.primaryLow, false],
    ["another CHECK", raw("23514", 'violates check constraint "theme_versions_preset_check"'), 422, t.invalidInput, false],
    ["the app's refusal, out of date", new ThemeRefusal(t.publishedChanged, true), 409, t.publishedChanged, true],
    ["the app's refusal", new ThemeRefusal(t.primaryLow), 422, t.primaryLow, false],
    ["the database down", new Error("connection refused"), 500, t.saveError, false],
    ["another SQLSTATE", raw("40001", "could not serialize access"), 500, t.saveError, false],
  ] as const)("%s: %i", async (_name, error, status, text, stale) => {
    asSession.mockRejectedValueOnce(error);
    const answer = await writeWithStatus("theme.image_upload", scope, async () => "done");
    const result = stale ? { success: false, error: text, stale: true } : { success: false, error: text };
    expect(answer).toEqual({ result, status });
    asSession.mockRejectedValueOnce(error);
    expect(await write("theme.save_draft", scope, async () => "done")).toEqual(result);
  });

  it("answers 200 with the data when the write succeeds, and write() the same result", async () => {
    asSession.mockImplementation(async (_scope: unknown, fn: (tx: unknown) => Promise<unknown>) => fn({}));
    expect(await writeWithStatus("theme.image_upload", scope, async () => "done")).toEqual({ result: { success: true, data: "done" }, status: 200 });
    expect(await write("theme.save_draft", scope, async () => "done")).toEqual({ success: true, data: "done" });
  });
});
