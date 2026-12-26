"use client";

import { SeenIn } from "@/components/seen-in";
import { Button } from "@/components/ui/button";
import { messages } from "@/lib/i18n/es-MX";
import { GLASS_VARIANTS, type GlassVariant } from "@/lib/theme/glass-variant";

// D18 (Phase 11): the choices of «Tema» that its assistant offers too, in one
// place since PR 7g-3.
const t = messages.themeManager;

export const THEME_RADIO = "h-4 w-4 shrink-0 border-control bg-surface-raised text-accent-fg focus:ring-focus";
export const THEME_CHECK = "h-4 w-4 shrink-0 rounded-sm border-control bg-surface-raised text-accent-fg focus:ring-focus";
export const THEME_OPTION = "flex min-h-11 items-center gap-3 text-sm text-fg";

/** PR 7f-3: the variant of Glass, shown only with Glass chosen. Each option is described by what it looks like. */
export function GlassVariantChoice({ value, disabled, onPick }: { value: GlassVariant; disabled?: boolean; onPick: (variant: GlassVariant) => void }) {
  return (
    <fieldset aria-describedby="theme-glass-variant-seen theme-glass-variant-hint">
      <legend className="mb-1 text-sm font-medium text-fg-muted">{t.glassVariantLegend}</legend>
      <p id="theme-glass-variant-seen" className="mb-1 text-xs text-fg-subtle">
        <SeenIn>{t.seenIn.glassVariant}</SeenIn>
      </p>
      <p id="theme-glass-variant-hint" className="mb-1 text-xs text-fg-subtle">
        {t.glassVariantHint}
      </p>
      {GLASS_VARIANTS.map((variant) => (
        <div key={variant} className="pb-1">
          <label className={THEME_OPTION}>
            <input
              type="radio"
              name="theme-glass-variant"
              value={variant}
              checked={value === variant}
              disabled={disabled}
              onChange={() => onPick(variant)}
              aria-describedby={`theme-glass-variant-${variant}`}
              className={THEME_RADIO}
            />
            <span>{t.glassVariants[variant].name}</span>
          </label>
          <p id={`theme-glass-variant-${variant}`} className="pl-7 text-xs text-fg-subtle">
            {t.glassVariants[variant].hint}
          </p>
        </div>
      ))}
    </fieldset>
  );
}

/**
 * PR 7d (the user's answer 2): a primary color that does not pass, in plain words, with «Aplicar sugerencia» when there
 * is one. The region is always there, so the message is announced when a choice makes it appear.
 */
export function PrimaryProblem({
  id,
  low,
  text,
  suggestion,
  disabled,
  onApply,
}: {
  id: string;
  low: boolean;
  text: string;
  suggestion: string | null;
  disabled: boolean;
  /** Takes the suggestion and moves the focus off the button, which goes away (WCAG 2.4.3). */
  onApply: (suggestion: string) => void;
}) {
  return (
    <div aria-live="polite" id={id}>
      {low && (
        <div className="flex flex-wrap items-center gap-3">
          <p className="text-sm text-danger-fg">{text}</p>
          {suggestion && (
            <Button variant="secondary" disabled={disabled} onClick={() => onApply(suggestion)}>
              {t.applySuggestion}
            </Button>
          )}
        </div>
      )}
    </div>
  );
}
