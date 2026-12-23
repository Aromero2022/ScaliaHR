// D18 (Phase 11, PR 7e-2a): what the top bar shows of the tenant's published
// brand. Types only (plain data, D41): the shell is a client component and
// imports nothing that reads the database.

/** A logo as the bar shows it: its /api/brand path and its stored size, so the image reserves its box. */
export interface BarLogo {
  src: string;
  width: number;
  height: number;
}

export interface BarBrand {
  /** The company's name: the logo's text alternative. */
  name: string;
  /** The logo for light backgrounds, and the one for dark backgrounds; at least one of them. */
  light: BarLogo | null;
  dark: BarLogo | null;
}
