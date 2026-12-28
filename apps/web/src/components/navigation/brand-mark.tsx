import type { BarBrand, BarLogo } from "@/lib/theme/bar-brand-view";

/**
 * D18 (Phase 11, PR 7e-2a, the user's answers 2 and 3 of PR 7e-2): the mark at
 * the start of the top bar. Without the tenant's brand (no published version,
 * no logo, or a session without a tenant), Scalia's «S» and «Scalia HR», as
 * before. With it, the company's logo in their place, with the company's name
 * as its text alternative, never a link, at most 32 px high and 160 px wide
 * at 100 % (2 and 10 rem: they grow with the person's font size, PR 7h-2), and
 * narrower when the bar has no room for it.
 * With both logos the theme's variables pick one by the bar's color in each
 * mode (data-bar-logo, globals.css); with one, that one shows in every mode.
 */
/* eslint-disable @next/next/no-img-element -- the files come from /api/brand, which the server checks; next/image would fetch them again through its optimizer. */
export function BrandMark({ brand }: { brand?: BarBrand | null }) {
  if (!brand) {
    return (
      <>
        <div className="flex h-8 w-8 items-center justify-center rounded-lg bg-accent text-sm font-bold text-on-accent" aria-hidden="true">
          S
        </div>
        <span className="text-lg font-bold text-on-header">Scalia HR</span>
      </>
    );
  }
  const both = brand.light !== null && brand.dark !== null;
  const image = (logo: BarLogo, variant: "light" | "dark") => (
    <img
      src={logo.src}
      alt={brand.name}
      width={logo.width}
      height={logo.height}
      data-bar-logo={both ? variant : undefined}
      // With both, the one the mode hides waits until a mode shows it (PR 7e-2a: a browser does not load a lazy
      // image that is not displayed). A logo that does not load leaves its alternative in the bar's text color.
      loading={both ? "lazy" : undefined}
      className="h-8 w-auto min-w-0 max-w-40 object-contain text-sm text-on-header"
    />
  );
  return (
    <>
      {brand.light && image(brand.light, "light")}
      {brand.dark && image(brand.dark, "dark")}
    </>
  );
}
