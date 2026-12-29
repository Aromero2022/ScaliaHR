import { ROUTES } from "../e2e/support/protected-routes";

/**
 * D40, D44 (PR 7i-2): the user's decisions 2, 3 and 4 of 2026-12-28. The widths, presets, modes and preferences are
 * written out here; the pages are ROUTES's (support/protected-routes.ts), and the tests pin their count (41 states,
 * 3,690 scans). axe-walk-coverage.test.ts compares the walk's plan with this list, and axe-walk-run.test.ts what the
 * walk does on a page.
 */
export const WIDTHS_DECIDED = [360, 768, 1280];
export const PRESETS_DECIDED = ["clean", "glass", "soft", "midnight", "editorial", "bento"];
export const MODES_DECIDED = ["claro", "oscuro", "alto contraste claro", "alto contraste oscuro"];
export const PREFERENCES_DECIDED = ["letra muy grande", "densidad compacta"];
export const STATES = ROUTES.flatMap((route) => [route.name, ...(route.then ?? []).map((step) => step.name)]);

const each = <A, B>(as: readonly A[], bs: readonly B[]): [A, B][] => as.flatMap((a) => bs.map((b): [A, B] => [a, b]));
/** Every scan the decisions ask for, by its name. */
export const EXPECTED = each(STATES, WIDTHS_DECIDED).flatMap(([state, width]) => [
  ...each(PRESETS_DECIDED, MODES_DECIDED).map(([preset, mode]) => `recorrido ${state} ${width}px: preset ${preset} (${mode})`),
  ...PREFERENCES_DECIDED.map((preference) => `recorrido ${state} ${width}px: preset clean (claro), ${preference}`),
  ...MODES_DECIDED.map((mode) => `recorrido ${state} ${width}px: preset glass (${mode}), transparencia reducida`),
]);
