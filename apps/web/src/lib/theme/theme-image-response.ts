// D18 (Phase 11, PR 7e-1): the upload route's answer, checked before the
// editor keeps it (zod/mini, loaded with import() like pending-notice.ts: no
// zod in the editor's own bundle). A refusal without its JSON (a proxy's page,
// the limiter's 429) is said with the text for its status.
import * as z from "zod/mini";
import { messages } from "@/lib/i18n/es-MX";
import type { ThemeImageActionResult } from "./theme-input";

const ie = messages.themeManager.imageErrors;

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
]);

/** The route's answer as the editor takes it. */
export function readImageAnswer(status: number, body: unknown): ThemeImageActionResult {
  if (status === 429) return { success: false, error: ie.tooMany };
  if (status === 503) return { success: false, error: ie.busy };
  const parsed = Answer.safeParse(body);
  if (!parsed.success) return { success: false, error: ie.failed };
  // A 200 carries success: anything else that claims it is not the route's answer.
  if (parsed.data.success !== (status === 200)) return { success: false, error: ie.failed };
  return parsed.data;
}
