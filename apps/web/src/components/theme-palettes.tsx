"use client";

import { useEffect, useMemo, useState } from "react";
import { SeenIn } from "@/components/seen-in";
import { THEME_OPTION, THEME_RADIO } from "@/components/theme-choices";
import { PaletteSample, type SampleCompany } from "@/components/theme-samples";
import { Skeleton } from "@/components/ui/skeleton";
import { messages } from "@/lib/i18n/es-MX";
import { barLogoVariant } from "@/lib/theme/bar-logo";
import { type Brand, brandedPreset, usableBrand } from "@/lib/theme/brand";
import { type LogoColors, logoLoss, type LogoPalette, type LogoPaletteId, logoPalettes, UNREAD } from "@/lib/theme/logo-palettes";
import { logoColorsOf } from "@/lib/theme/logo-pixels";
import type { ThemePreset } from "@/lib/theme/tokens";

// D18, D40 (Phase 11, PR 7g-4; the user's answers of 2026-12-25 to
// 2026-12-27): the colors of the assistant's first step: «Dejar los colores
// como están», chosen until one picks another, and the palettes made of the
// logo (logo-palettes.ts). Picking one changes the form; «Siguiente» saves it,
// like any other choice. A new logo changes what is offered and never what is
// chosen: colors that no option has are «Los colores que elegiste».
//
// Each option is a picture of the bar with the company's logo and of a button,
// with no words, and its description says whether the bar is light or dark.
// What the logo says of the colors is in the live region under them: that they
// do not come from it, the color that had to be moved, and why the logo is not
// seen whole on the bar of the colors chosen, which never blocks.
const c = messages.themeManager.assistant.colors;

type Colors = Pick<Brand, "primary" | "secondary">;
type OptionId = "keep" | LogoPaletteId | "mine";
type Option = Colors & { id: OptionId };

const same = (a: Colors, b: Colors) => a.primary === b.primary && a.secondary === b.secondary;

/** A logo as the assistant holds it: `copy` is its blob once it was read, `failed` when it could not be. */
type LogoCopy = { copy: string | null; failed: boolean };

/** The colors of a logo: null without one, undefined until they are read. */
function useLogoColors(logo: LogoCopy | null): LogoColors | null | undefined {
  const [read, setRead] = useState<{ copy: string; colors: LogoColors } | null>(null);
  const copy = logo?.copy ?? null;
  useEffect(() => {
    if (copy === null) return;
    let current = true;
    void logoColorsOf(copy).then((colors) => {
      if (current) setRead({ copy, colors });
    });
    return () => {
      current = false;
    };
  }, [copy]);
  if (logo === null) return null;
  if (logo.failed) return UNREAD;
  return read !== null && read.copy === copy ? read.colors : undefined;
}

interface PaletteChoice {
  options: readonly Option[];
  checked: OptionId;
  /** What was read of the logos, and its palettes; null until the first reading ends. */
  read: { light: LogoColors | null; dark: LogoColors | null; palettes: readonly LogoPalette[] } | null;
  pick: (option: Option) => void;
}

/** What step 1 offers and which option is chosen. The assistant holds it, so another step does not lose it. */
export function usePaletteChoice({
  presets,
  light: lightLogo,
  dark: darkLogo,
  opening,
  form,
  onPick,
}: {
  presets: readonly ThemePreset[];
  light: LogoCopy | null;
  dark: LogoCopy | null;
  /** The colors there were when the assistant was opened. */
  opening: Colors;
  form: Colors;
  onPick: (colors: Colors) => void;
}): PaletteChoice {
  const [picked, setPicked] = useState<OptionId>("keep");
  const light = useLogoColors(lightLogo);
  const dark = useLogoColors(darkLogo);
  const now = useMemo(() => (light === undefined || dark === undefined ? null : { light, dark, palettes: logoPalettes(presets, light, dark) }), [presets, light, dark]);
  // What is on the screen stays until the new logo has been read.
  const [read, setRead] = useState(now);
  if (now !== null && now !== read) setRead(now);

  // Kept once shown, so trying another option with the arrow keys does not lose it; without a palette to try (the logos
  // are in each other's place), only while it is the one chosen.
  const [mine, setMine] = useState<Colors | null>(null);
  const showMine = mine !== null && (read?.palettes.length !== 0 || same(mine, form));
  const options = useMemo((): Option[] => {
    const offered: Option[] = [{ id: "keep", ...opening }, ...(read?.palettes ?? [])];
    return showMine && !offered.some((option) => same(option, mine)) ? [...offered, { id: "mine", ...mine }] : offered;
  }, [opening, read, mine, showMine]);
  // Two options may have the same colors: the one picked, while its colors are still the form's.
  const match = options.find((option) => option.id === picked && same(option, form)) ?? options.find((option) => same(option, form));
  if (!match) setMine({ primary: form.primary, secondary: form.secondary });

  return {
    options,
    checked: match?.id ?? "mine",
    read,
    pick: ({ id, primary, secondary }) => {
      setPicked(id);
      onPick({ primary, secondary });
    },
  };
}

export function ThemePalettes({
  choice: { options, checked, read, pick },
  preset,
  font,
  bar,
  company,
  disabled,
}: {
  choice: PaletteChoice;
  /** The style chosen, without a variant or colors of the company. */
  preset: ThemePreset;
  font: Brand["font"];
  /** The bar's color with the colors chosen, in light mode. */
  bar: string;
  company: SampleCompany;
  disabled: boolean;
}) {
  const looks = useMemo(
    () => new Map(options.map(({ id, primary, secondary }) => [id, brandedPreset(preset, usableBrand(preset, { primary, secondary, font }).brand)])),
    [options, preset, font],
  );
  return (
    <fieldset aria-describedby="assistant-colors-seen" className="space-y-3">
      <legend>
        <h3 className="text-sm font-semibold text-fg">{c.heading}</h3>
      </legend>
      <p id="assistant-colors-seen" className="text-xs text-fg-subtle">
        <SeenIn>{c.seenIn}</SeenIn>
      </p>
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
        {options.map((option) => (
          <label key={option.id} className="cursor-pointer rounded-xl border-2 border-control p-2 has-[:checked]:border-accent-fg">
            <PaletteSample preset={looks.get(option.id)!} company={company} />
            <span className={THEME_OPTION}>
              <input
                type="radio"
                name="assistant-colors"
                value={option.id}
                checked={checked === option.id}
                disabled={disabled}
                onChange={() => pick(option)}
                aria-describedby={`assistant-colors-${option.id}`}
                className={THEME_RADIO}
              />
              <span>{c.names[option.id]}</span>
            </span>
            <span id={`assistant-colors-${option.id}`} hidden>
              {c.bar[barLogoVariant(looks.get(option.id)!.light.colors.header)]}
            </span>
          </label>
        ))}
        {read === null && [0, 1, 2].map((i) => <Skeleton key={i} className="h-32" />)}
      </div>
      {/* Always there, so what a new logo or a choice makes appear is announced (WCAG 4.1.3). */}
      <div aria-live="polite" className="space-y-2 text-sm text-fg-muted">
        {read && <LogoNotes read={read} bar={bar} />}
      </div>
    </fieldset>
  );
}

// Forced colors would paint both samples alike.
const SWATCH = "h-5 w-5 shrink-0 rounded-sm border border-line forced-color-adjust-none";

/** What the logo says of the colors offered, and of the bar of the ones chosen. */
function LogoNotes({ read: { light, dark, palettes }, bar }: { read: NonNullable<PaletteChoice["read"]>; bar: string }) {
  // No bar shows both logos: each one is in the other's place.
  if (palettes.length === 0) return <p className="text-warning-fg">{c.swapped}</p>;
  const moved = new Map(palettes.flatMap(({ from, primary }) => (from !== null && from !== primary ? [[from, primary]] : [])));
  const loss = logoLoss(bar, light, dark);
  const darkBar = barLogoVariant(bar) === "dark";
  const fromLogo = palettes.some(({ from }) => from !== null);
  return (
    <>
      {/* A new node for new palettes, and below for another bar: the same words again are announced again. */}
      <p key={palettes.map(({ primary, secondary }) => `${primary} ${secondary}`).join()} className={fromLogo ? "sr-only" : undefined}>
        {fromLogo ? c.fromLogo : c.notFromLogo}
      </p>
      {moved.size > 0 && (
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
          <p>{c.moved(moved.size)}</p>
          {[...moved].map(([from, primary]) => (
            <span key={from} aria-hidden="true" className="flex items-center gap-2">
              {c.before} <span className={SWATCH} style={{ backgroundColor: from }} /> {c.after} <span className={SWATCH} style={{ backgroundColor: primary }} />
            </span>
          ))}
        </div>
      )}
      {loss && (
        <p key={`${loss} ${bar}`} className="text-warning-fg">
          {c.loss[loss](darkBar ? (dark ? "another" : "add") : "none")}
        </p>
      )}
    </>
  );
}
