import { describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { messages } from "@/lib/i18n/es-MX";
import { readImageAnswer } from "@/lib/theme/theme-image-response";

/**
 * D18 (Phase 11, PR 7e-1): the editor keeps only an answer shaped as the
 * upload route's: a success with status 200, a refusal with its own text, and
 * the limiter's 429 or the queue's 503 with theirs. Anything else is never a
 * draft to keep: after a 200 or with a 5xx the write may have been done, so it
 * is uncertain and marks the screen out of date; with any other status it is
 * "could not upload".
 */

const ie = messages.themeManager.imageErrors;
const uncertain = { success: false, error: messages.themeManager.errors.uncertain, stale: true };
const fileId = randomUUID();
const ok = {
  success: true,
  data: {
    message: "Guardamos.",
    draft: { id: randomUUID(), updatedAt: "2026-12-21 10:00:00.123456+00", version: 3 },
    image: { fileId, sha256: "a".repeat(64), width: 10, height: 20, url: `/api/files/${fileId}?e=1&s=x` },
  },
};

describe("readImageAnswer (PR 7e-1)", () => {
  it("keeps the route's success and its refusals as they came", () => {
    expect(readImageAnswer(200, ok)).toEqual(ok);
    expect(readImageAnswer(409, { success: false, error: "cambió", stale: true })).toEqual({ success: false, error: "cambió", stale: true });
    expect(readImageAnswer(422, { success: false, error: ie.unsafe_svg })).toEqual({ success: false, error: ie.unsafe_svg });
  });

  it("says the limiter's and the queue's refusals with their own text", () => {
    expect(readImageAnswer(429, { error: "too_many_requests" })).toEqual({ success: false, error: ie.tooMany });
    expect(readImageAnswer(503, { success: false, error: ie.busy })).toEqual({ success: false, error: ie.busy });
  });

  it("keeps nothing else: after a 200 or with a 5xx it is uncertain, with any other status nothing was written", () => {
    expect(readImageAnswer(200, { ...ok, extra: 1 })).toEqual(uncertain);
    expect(readImageAnswer(200, { ...ok, data: { ...ok.data, image: { ...ok.data.image, url: "https://evil.example/x" } } })).toEqual(uncertain);
    expect(readImageAnswer(200, { success: false, error: "x" })).toEqual(uncertain);
    expect(readImageAnswer(500, null)).toEqual(uncertain);
    expect(readImageAnswer(502, "<html>Bad gateway</html>")).toEqual(uncertain);
    expect(readImageAnswer(201, ok)).toEqual({ success: false, error: ie.failed });
    expect(readImageAnswer(413, null)).toEqual({ success: false, error: ie.failed });
    expect(readImageAnswer(400, { success: true })).toEqual({ success: false, error: ie.failed });
  });
});
