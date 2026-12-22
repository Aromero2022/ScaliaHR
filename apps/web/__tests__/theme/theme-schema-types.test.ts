// D18 (Phase 11, PR 7e-2a): `satisfies` checks one way only, that what a schema reads fits its type; a key the type
// names and the schema leaves out, or one the schema reads and the type does not name, would still pass. These hold
// each schema equal to its type, both ways; tsc checks them (expectTypeOf does nothing when the test runs).
import { describe, expectTypeOf, it } from "vitest";
import type { z } from "zod";
import type { ImageAnswerRead } from "@/lib/theme/theme-image-response";
import type {
  RemoveThemeImage,
  RemoveThemeImageInput,
  ResetTheme,
  ResetThemeInput,
  RestoreThemeVersion,
  RestoreThemeVersionInput,
  SaveThemeDraft,
  SaveThemeDraftInput,
  ThemeDraftRef,
  ThemeDraftRefInput,
  ThemeImageActionResult,
  ThemeImageQuery,
  ThemeImageSpaceParam,
} from "@/lib/theme/theme-input";
import type { ThemeImageSpace } from "@/lib/theme/image-spaces";

describe("the theme's schemas and their types (PR 7e-2a)", () => {
  it("read exactly the type they are checked against", () => {
    expectTypeOf<z.output<typeof ThemeDraftRef>>().toEqualTypeOf<ThemeDraftRefInput>();
    expectTypeOf<z.output<typeof SaveThemeDraft>>().toEqualTypeOf<SaveThemeDraftInput>();
    expectTypeOf<z.output<typeof RestoreThemeVersion>>().toEqualTypeOf<RestoreThemeVersionInput>();
    expectTypeOf<z.output<typeof ResetTheme>>().toEqualTypeOf<ResetThemeInput>();
    expectTypeOf<z.output<typeof ThemeImageSpaceParam>>().toEqualTypeOf<ThemeImageSpace>();
    expectTypeOf<z.output<typeof RemoveThemeImage>>().toEqualTypeOf<RemoveThemeImageInput>();
    expectTypeOf<z.output<typeof ThemeImageQuery>>().toEqualTypeOf<ThemeDraftRefInput | null>();
    expectTypeOf<ImageAnswerRead>().toEqualTypeOf<ThemeImageActionResult>();
  });
});
