import type { Locale } from "./contract.js";

/**
 * D18 (Phase 11, PR 7e-2b): the tenant's logo for light backgrounds, as its email copy: a PNG of at most 480 × 80
 * px that the worker read from the tenant's private storage and checked against its row. It is attached inline
 * (CID), never linked: the bucket is private, and an external URL could be a tracking pixel.
 */
export interface EmailLogo {
  png: Uint8Array;
  width: number;
  height: number;
}

/** What the tenant has configured (its published theme). Every field is optional. */
export interface TenantBranding {
  tenantName?: string | null;
  primaryColor?: string | null;
  locale?: string | null;
  logo?: EmailLogo | null;
}

/** The logo as the email shows it: its PNG, the Content-ID that names it, and the size it is drawn at. */
export interface ResolvedLogo {
  cid: string;
  png: Uint8Array;
  width: number;
  height: number;
}

export interface ResolvedBranding {
  tenantName: string;
  logo: ResolvedLogo | null;
  primaryColor: string;
  buttonTextColor: string;
  /** The company name's color when there is no logo: the primary color when it reaches its contrast, else the text's. */
  nameColor: string;
  locale: Locale | null;
}

export const DEFAULT_BRANDING = {
  tenantName: "ScaliaHR",
  primaryColor: "#4F46E5",
} as const;

/** One image per message: a fixed Content-ID, which names no tenant, file or hash. */
export const EMAIL_LOGO_CID = "logo@scaliahr";
/** The copy is up to 80 px high (twice the drawing, for dense screens) and is drawn at most 40 px high. */
export const EMAIL_LOGO_HEIGHT = 40;
/** The company name in the header, without a logo: 20 px and bold. */
export const NAME_TEXT = { fontSize: 20, fontWeight: 700 } as const;
/** The header's text color (the heading's), used for the name when the primary color does not reach its contrast. */
export const TEXT_COLOR = "#111827";

const HEX = /^#[0-9a-fA-F]{6}$/;

function luminance(hex: string): number {
  const channels = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255);
  const [r, g, b] = channels.map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

export function contrastRatio(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

/**
 * The contrast a text needs on its background (WCAG 1.4.3, as the user set it on 2026-12-22): 4.5:1, or 3:1 only
 * for text of 18.66 px or more in bold.
 */
export function textContrastMinimum(text: { fontSize: number; fontWeight: number }): number {
  return text.fontSize >= 18.66 && text.fontWeight >= 700 ? 3 : 4.5;
}

/** The size the logo is drawn at: 40 px high, or its own height when it is shorter (never enlarged). */
function resolveLogo(logo: EmailLogo | null | undefined): ResolvedLogo | null {
  if (!logo || logo.png.byteLength === 0) return null;
  const { width, height } = logo;
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1) return null;
  const drawn = Math.min(EMAIL_LOGO_HEIGHT, height);
  return { cid: EMAIL_LOGO_CID, png: logo.png, width: Math.max(1, Math.round((width * drawn) / height)), height: drawn };
}

/**
 * Applies the tenant's logo and primary color when they are valid, and the
 * ScaliaHR brand otherwise. The button text color is white or near-black,
 * whichever reaches 4.5:1 against the primary color; a color that reaches
 * neither falls back to the default brand color. PR 7e-2b: the company name,
 * shown without a logo, takes the primary color (the tenant's, before that
 * fallback) only when it reaches its contrast on white, and the text's color
 * otherwise.
 */
export function resolveBranding(input?: TenantBranding | null): ResolvedBranding {
  const tenantName = input?.tenantName?.trim() || DEFAULT_BRANDING.tenantName;
  let primaryColor = input?.primaryColor && HEX.test(input.primaryColor) ? input.primaryColor : DEFAULT_BRANDING.primaryColor;
  const nameColor = contrastRatio(primaryColor, "#FFFFFF") >= textContrastMinimum(NAME_TEXT) ? primaryColor : TEXT_COLOR;

  const pickText = (bg: string) =>
    contrastRatio(bg, "#FFFFFF") >= 4.5 ? "#FFFFFF" : contrastRatio(bg, "#111827") >= 4.5 ? "#111827" : null;
  let buttonTextColor = pickText(primaryColor);
  if (!buttonTextColor) {
    primaryColor = DEFAULT_BRANDING.primaryColor;
    buttonTextColor = "#FFFFFF";
  }

  const locale = input?.locale === "es" || input?.locale === "en" ? input.locale : null;
  return { tenantName, logo: resolveLogo(input?.logo), primaryColor, buttonTextColor, nameColor, locale };
}
