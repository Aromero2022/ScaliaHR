import { describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { RemoveThemeImage, ThemeImageQuery, ThemeImageSpaceParam } from "@/lib/theme/theme-input";

/**
 * D18 (Phase 11, PR 7e-1): what «Quitar» and the upload route take, with zod
 * .strict(): one of the three spaces of this PR (the favicon is PR 7e-2's, the
 * banner PR 8's, Glass's background PR 7f's), the draft with its updated_at or
 * nothing, and no other key.
 *
 * PR 7e-2a: the favicon joins them, the fourth space, and the list is checked
 * whole, in the editor's order.
 *
 * PR 7f-2: Glass's background is the fifth, last in that order. The banner
 * (PR 8's) and the emails' copy of the logo stay outside the list.
 */

const draft = { id: randomUUID(), updatedAt: "2026-12-21 10:11:12.123456+00" };

describe("the image inputs (PR 7e-1)", () => {
  it("take the five spaces of PRs 7e-1, 7e-2a and 7f-2 only", () => {
    expect(ThemeImageSpaceParam.options).toEqual(["logo_light", "logo_dark", "favicon", "login_background", "glass_background"]);
    for (const space of ["logo_light", "logo_dark", "favicon", "login_background", "glass_background"]) {
      expect(ThemeImageSpaceParam.safeParse(space).success, space).toBe(true);
    }
    for (const space of ["banner", "email_logo", "", "LOGO_LIGHT", "FAVICON", "GLASS_BACKGROUND", "glass-background"]) {
      expect(ThemeImageSpaceParam.safeParse(space).success, space).toBe(false);
    }
  });

  it("«Quitar» takes the draft or null, and the space, nothing else", () => {
    expect(RemoveThemeImage.parse({ draft, space: "logo_dark" })).toEqual({ draft, space: "logo_dark" });
    expect(RemoveThemeImage.parse({ draft: null, space: "login_background" })).toEqual({ draft: null, space: "login_background" });
    expect(RemoveThemeImage.parse({ draft, space: "glass_background" })).toEqual({ draft, space: "glass_background" });
    expect(RemoveThemeImage.safeParse({ draft, space: "banner" }).success).toBe(false);
    expect(RemoveThemeImage.safeParse({ draft, space: "logo_dark", extra: true }).success).toBe(false);
    expect(RemoveThemeImage.safeParse({ draft: { ...draft, version: 1 }, space: "logo_dark" }).success).toBe(false);
    expect(RemoveThemeImage.safeParse({ space: "logo_dark" }).success).toBe(false);
  });

  it("the route's query is the draft with its updated_at, or nothing", () => {
    expect(ThemeImageQuery.parse({})).toBeNull();
    expect(ThemeImageQuery.parse({ draft: draft.id, updatedAt: draft.updatedAt })).toEqual(draft);
    expect(ThemeImageQuery.safeParse({ draft: draft.id }).success).toBe(false);
    expect(ThemeImageQuery.safeParse({ updatedAt: draft.updatedAt }).success).toBe(false);
    expect(ThemeImageQuery.safeParse({ draft: "not-a-uuid", updatedAt: draft.updatedAt }).success).toBe(false);
    expect(ThemeImageQuery.safeParse({ draft: draft.id, updatedAt: draft.updatedAt, space: "logo_light" }).success).toBe(false);
  });
});
