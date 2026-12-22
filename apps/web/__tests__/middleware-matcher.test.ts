import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/supabase/middleware", () => ({ updateSession: vi.fn() }));

import { config } from "@/middleware";

// Next.js compiles the matcher source as a regular expression anchored to the path.
const matcher = new RegExp(`^${config.matcher[0]}$`);

describe("middleware matcher", () => {
  it("skips /api/health so healthchecks never need a session", () => {
    expect(matcher.test("/api/health")).toBe(false);
  });

  it("still runs on paths that only start like the health check", () => {
    expect(matcher.test("/api/healthz")).toBe(true);
    expect(matcher.test("/api/health/details")).toBe(true);
  });

  it("still runs on protected pages and other API routes", () => {
    expect(matcher.test("/dashboard")).toBe(true);
    expect(matcher.test("/admin-center")).toBe(true);
    expect(matcher.test("/api/lms/launch")).toBe(true);
  });

  it("runs on the stored-file route, which ends in an id and never in an image extension (D75, PR 7a)", () => {
    expect(matcher.test("/api/files/0f6c3a52-1b7e-4c2d-9a4f-6d1e2b3c4d5e")).toBe(true);
  });

  it("runs on the login's brand route, which ends in a hash and never in an image extension (D18, PR 7c)", () => {
    expect(matcher.test(`/login/brand/0f6c3a52-1b7e-4c2d-9a4f-6d1e2b3c4d5e/${"a".repeat(64)}`)).toBe(true);
  });

  it("runs on the session's brand route, which ends in a hash and never in an image extension (D18, PR 7e-2a)", () => {
    expect(matcher.test(`/api/brand/0f6c3a52-1b7e-4c2d-9a4f-6d1e2b3c4d5e/${"a".repeat(64)}`)).toBe(true);
  });
});
