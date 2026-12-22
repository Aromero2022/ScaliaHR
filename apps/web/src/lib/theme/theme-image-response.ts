// D18 (Phase 11, PR 7e-1): the upload route's answer, checked before the
// editor keeps it (zod/mini, loaded with import() like pending-notice.ts: no
// zod in the editor's own bundle). The limiter's 429 and the gate's 503 are
// said with the text for their status. An answer that is not the route's (a
// proxy's page) after a 200 or with a 5xx may hide a write that was done: it is
// uncertain, and the screen offers to load the draft as it is now; with any
// other status nothing was written.
import * as z from "zod/mini";
import { messages } from "@/lib/i18n/es-MX";
import type { ThemeImageActionResult } from "./theme-input";

const t = messages.themeManager;
const ie = t.imageErrors;

const Answer = z.union([
  z.strictObject({
    success: z.literal(true),
    data: z.strictObject({
      message: z.string(),
      draft: z.strictObject({ id: z.string(), updatedAt: z.string(), version: z.number() }),
      image: z.nullable(
        z.strictObject({ fileId: z.string(), sha256: z.string(), width: z.number(), height: z.number(), url: z.string().check(z.startsWith("/api/files/")) }),
      ),
    }),
  }),
  z.strictObject({ success: z.literal(false), error: z.string(), stale: z.optional(z.literal(true)) }),
  // PR 7e-2a: what the route answers and what the editor keeps cannot drift apart.
]) satisfies z.ZodMiniType<ThemeImageActionResult>;

/** What the schema reads; theme-schema-types.test.ts holds it equal to ThemeImageActionResult, both ways (PR 7e-2a). */
export type ImageAnswerRead = z.infer<typeof Answer>;

/** The route's answer as the editor takes it. */
export function readImageAnswer(status: number, body: unknown): ThemeImageActionResult {
  if (status === 429) return { success: false, error: ie.tooMany };
  if (status === 503) return { success: false, error: ie.busy };
  const parsed = Answer.safeParse(body);
  // A 200 carries success: anything else that claims it is not the route's answer.
  if (parsed.success && parsed.data.success === (status === 200)) return parsed.data;
  if (status === 200 || status >= 500) return { success: false, error: t.errors.uncertain, stale: true };
  return { success: false, error: ie.failed };
}
