// D40 — Tailwind's shadow scale with the opacity in the hex color. A preset
// gives three colors: soft (2xs, xs), strong (sm to xl) and deep (2xl); dark
// mode needs darker ones to show.
import type { ShadowSet } from "../tokens";

export const shadows = (soft: string, strong: string, deep: string): ShadowSet => ({
  "2xs": `0 1px ${soft}`,
  xs: `0 1px 2px 0 ${soft}`,
  sm: `0 1px 3px 0 ${strong}, 0 1px 2px -1px ${strong}`,
  md: `0 4px 6px -1px ${strong}, 0 2px 4px -2px ${strong}`,
  lg: `0 10px 15px -3px ${strong}, 0 4px 6px -4px ${strong}`,
  xl: `0 20px 25px -5px ${strong}, 0 8px 10px -6px ${strong}`,
  "2xl": `0 25px 50px -12px ${deep}`,
});
