"use client";

import { useEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import { flushSync } from "react-dom";
import { ThemeImages } from "@/components/theme-images";
import { SeenIn } from "@/components/seen-in";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { InputField } from "@/components/ui/field";
import { Table, type Column } from "@/components/ui/table";
import { messages } from "@/lib/i18n/es-MX";
import { fullReload } from "@/lib/navigation/full-reload";
import {
  BRAND_FONTS,
  brandedPreset,
  brandProblems,
  isBrandHex,
  primarySuggestions,
  secondarySuggestions,
  suggestPrimary,
  usableBrand,
  type BrandFontId,
} from "@/lib/theme/brand";
import { barLogoVariant } from "@/lib/theme/bar-logo";
import { cssUrl } from "@/lib/theme/css-url";
import { DEFAULT_GLASS_VARIANT, GLASS_VARIANTS, type GlassVariant, paintedColors, withGlassVariant } from "@/lib/theme/glass-variant";
import { deriveHighContrast } from "@/lib/theme/high-contrast";
import { logoSuggestions, paletteOf } from "@/lib/theme/logo-colors";
import type { ThemeImageSpace } from "@/lib/theme/image-spaces";
import type {
  RemoveThemeImageInput,
  ResetThemeInput,
  RestoreThemeVersionInput,
  SaveThemeDraftInput,
  ThemeActionResult,
  ThemeDraftRefInput,
  ThemeDraftStamp,
  ThemeImageActionResult,
  ThemeImageView,
} from "@/lib/theme/theme-input";
import { COLOR_TOKENS, FONT_STACKS, type ColorSet, type PresetId, type ThemePreset } from "@/lib/theme/tokens";

// D18 (Phase 11, PR 7c): «Tema». The administrator picks a preset and the
// login opt-in, saves them as the draft and publishes it; a retired version is
// restored as a new one, and «Volver al tema predeterminado» retires the
// published version so the tenant uses Clean. The preset names and every date
// come from the server (the browser formats no date, D42, and imports no
// preset module, D40: the page hands it the presets as data). Every saved
// change loads the page in full (fullReload, D70): the action revalidated the
// tenant's cached theme, and the whole page shows the new one, its notice
// said once it has loaded.
//
// PR 7d, the editor (the user's answers 2 to 7): a primary color, a header
// color and one font on top of the preset, each «del preset» by default. The
// basic view offers eight suggestions per color that already pass; the
// advanced one, hidden until asked for, takes an exact #rrggbb. A primary
// color under 3:1 is said in plain words, with «Aplicar sugerencia», and
// blocks saving and publishing (the server and the database refuse it too);
// nothing is adjusted without saying. Changing the preset keeps the colors and
// checks them again. The preview shows only colors that pass, in light, dark
// and both high-contrast variants, and is inert. «Descartar cambios» puts the
// form back as saved; «Descartar borrador» discards the saved draft.
//
// The page hands the Server Actions over as props: this module imports
// nothing of actions.ts, whose server code checks a brand against all the
// presets (D40: no client module reaches them, theme-style.test.ts).
//
// PR 7e-1: the logos and the login's background (theme-images.tsx). An upload
// or «Quitar» changes the draft at once and answers it: the editor keeps that
// draft (its id, updated_at and number) and the images, and the form keeps
// what is not saved yet, without loading the page (nothing outside this page
// shows the draft). The light logo's colors (the dark one's when there is no
// light logo) are offered under each color,
// with a hint that says where they come from, never applied on their own. A refusal because the screen is out
// of date (another person saved, published or started the draft), or a write
// whose answer was lost, is said with «Cargar la versión vigente», and saving,
// publishing and uploading wait until then. A dialog keeps its text while it
// closes.
//
// PR 7f-2 (the user's answer 2 on this PR): with Glass chosen in the form,
// the samples «Claro» and «Oscuro» show Glass's layer (globals.css,
// [data-glass-preview]): the draft's image, or the theme's gradient, under
// the veil and the pane. The two high-contrast samples stay solid, as Glass
// is in those modes, and so do all four for a person whose own browser asks
// for less transparency, more contrast or forced colors. The image is read
// once, while its signed link is fresh, and kept as a blob: the link lasts
// minutes, and Glass may be chosen later.
//
// PR 7f-3 (the user's answers 8 to 12 on this PR): with Glass chosen, its
// variant is chosen right under the style, and «Claro» and «Oscuro» show it as
// it moves, before saving. The form keeps the variant while another style is
// chosen, and it is saved with the draft all the same. With «Intenso» the
// primary color has a stricter rule (brand.ts): one that does not pass is
// said, and blocks, as always.
const t = messages.themeManager;

const CARD = "space-y-5 rounded-xl border border-line bg-surface p-6";
const RADIO = "h-4 w-4 shrink-0 border-control bg-surface-raised text-accent-fg focus:ring-focus";
const CHECK = "h-4 w-4 shrink-0 rounded-sm border-control bg-surface-raised text-accent-fg focus:ring-focus";
const OPTION = "flex min-h-11 items-center gap-3 text-sm text-fg";
const SWATCH = "h-5 w-5 shrink-0 rounded-sm border border-line";

/** A version as the screen shows it: its preset's name, its files, its brand and its date, already formatted on the server. */
export interface ThemeVersionView {
  id: string;
  version: number;
  status: "published" | "retired";
  presetLabel: string;
  loginBrand: boolean;
  files: string;
  /** Its colors and font in words; null when it keeps the preset's. */
  brand: string | null;
  restoredFrom: number | null;
  when: string;
}

/** The brand values as stored: null keeps the preset's own. */
export interface ThemeBrandValues {
  primary: string | null;
  secondary: string | null;
  font: BrandFontId | null;
}

export interface ThemeDraftView extends ThemeBrandValues {
  id: string;
  version: number;
  updatedAt: string;
  presetId: PresetId;
  loginBrand: boolean;
  glassVariant: GlassVariant;
}

/** «Tema»'s Server Actions (app/(protected)/admin-center/theme/actions.ts), handed over by the page. */
export interface ThemeActions {
  save: (input: SaveThemeDraftInput) => Promise<ThemeActionResult>;
  publish: (input: ThemeDraftRefInput) => Promise<ThemeActionResult>;
  discard: (input: ThemeDraftRefInput) => Promise<ThemeActionResult>;
  restore: (input: RestoreThemeVersionInput) => Promise<ThemeActionResult>;
  reset: (input: ResetThemeInput) => Promise<ThemeActionResult>;
  /** PR 7e-1: «Quitar» an image of the draft. */
  removeImage: (input: RemoveThemeImageInput) => Promise<ThemeImageActionResult>;
}

export interface ThemeManagerProps {
  actions: ThemeActions;
  /** The six presets, as data: the editor checks colors and draws the preview with them. */
  presets: readonly ThemePreset[];
  published: (ThemeVersionView & ThemeBrandValues & { presetId: PresetId; glassVariant: GlassVariant }) | null;
  draft: ThemeDraftView | null;
  /** PR 7e-1: the draft's images, or the published version's when there is no draft, with signed links. */
  images: Readonly<Record<ThemeImageSpace, ThemeImageView | null>>;
  history: readonly ThemeVersionView[];
  canEdit: boolean;
}

type Pending = "save" | "publish" | "restore" | "reset" | "discard";
type DialogState = { kind: "publish" } | { kind: "reset" } | { kind: "discard" } | { kind: "restore"; id: string; version: number } | null;

interface ThemeForm extends ThemeBrandValues {
  presetId: PresetId;
  loginBrand: boolean;
  glassVariant: GlassVariant;
}

const CLEAN_FORM: ThemeForm = { presetId: "clean", loginBrand: false, primary: null, secondary: null, font: null, glassVariant: DEFAULT_GLASS_VARIANT };

function formOf(saved: ThemeForm | null): ThemeForm {
  if (!saved) return CLEAN_FORM;
  const { presetId, loginBrand, primary, secondary, font, glassVariant } = saved;
  return { presetId, loginBrand, primary, secondary, font, glassVariant };
}

const sameForm = (a: ThemeForm, b: ThemeForm) =>
  a.presetId === b.presetId &&
  a.loginBrand === b.loginBrand &&
  a.primary === b.primary &&
  a.secondary === b.secondary &&
  a.font === b.font &&
  a.glassVariant === b.glassVariant;

/** What the exact-color field holds, as the form takes it: "" is the preset's own; "1a2b3c" gets its "#". */
function normalizeHex(text: string): string {
  const value = text.trim().toLowerCase();
  return /^[0-9a-f]{6}$/.test(value) ? `#${value}` : value;
}

export function ThemeManager({ actions, presets, published, draft, images: shownImages, history, canEdit }: ThemeManagerProps) {
  const saved = formOf(draft ?? published);
  // The draft as the last write left it: an image write may start one, or change its updated_at (PR 7e-1).
  const [stamp, setStamp] = useState<ThemeDraftStamp | null>(
    draft && { id: draft.id, updatedAt: draft.updatedAt, version: draft.version },
  );
  const [images, setImages] = useState(shownImages);
  const [imageBusy, setImageBusy] = useState(false);
  const [stale, setStale] = useState(false);
  // PR 7e-2a: where an image write that found the screen out of date puts the focus.
  const reloadButton = useRef<HTMLButtonElement>(null);
  const [logoRead, setLogoRead] = useState<{ url: string; palette: readonly string[] } | null>(null);
  // PR 7f-2: Glass's background as the preview draws it, a blob address made from the signed link `url`.
  const [glassRead, setGlassRead] = useState<{ url: string; blob: string | null } | null>(null);
  const [form, setForm] = useState<ThemeForm>(saved);
  // The exact-color fields as typed; the form takes a value only once it is a color (or empty).
  const [primaryText, setPrimaryText] = useState(saved.primary ?? "");
  const [secondaryText, setSecondaryText] = useState(saved.secondary ?? "");
  const [advanced, setAdvanced] = useState(false);
  const [pending, setPending] = useState<Pending | null>(null);
  const [dialog, setDialog] = useState<DialogState>(null);
  const [error, setError] = useState<string | null>(null);
  const busy = pending !== null || imageBusy;

  const chosen = presets.find((p) => p.id === form.presetId) ?? presets[0]!;
  const draftLabel = presets.find((p) => p.id === draft?.presetId)?.label ?? draft?.presetId ?? "";
  // PR 7f-3: as its variant paints it, so the checks, the suggestions and the preview are «Intenso»'s when it is chosen.
  const preset = useMemo(() => withGlassVariant(chosen, form.glassVariant), [chosen, form.glassVariant]);
  const problems = useMemo(
    () => brandProblems(preset, { primary: form.primary, secondary: form.secondary, font: form.font }),
    [preset, form.primary, form.secondary, form.font],
  );
  const primaryLow = problems.includes("primary");
  const suggestion = primaryLow && form.primary !== null ? suggestPrimary(preset, form.primary) : null;
  const primaryTextBad = primaryText.trim() !== "" && !isBrandHex(normalizeHex(primaryText));
  const secondaryTextBad = secondaryText.trim() !== "" && !isBrandHex(normalizeHex(secondaryText));
  // Anything marked blocks saving and publishing (the user's answers 2 and 4); so does a screen out of date (PR 7e-1).
  const blocked = problems.length > 0 || primaryTextBad || secondaryTextBad || stale;
  const changed = !sameForm(form, saved);
  // Without a draft there is nothing to publish until a save (or an image, PR 7e-1) starts one.
  const dirty = stamp !== null && changed;
  // A hex field half typed is a change too: «Descartar cambios» takes it back, though the form still holds the saved color.
  const discardable = changed || primaryTextBad || secondaryTextBad;

  const primaryOptions = useMemo(
    () => primarySuggestions(preset).map((s) => ({ ...s, label: t.primaryHues[s.id] })),
    [preset],
  );
  const secondaryOptions = useMemo(
    () => secondarySuggestions().map((s) => ({ ...s, label: t.secondaryHues[s.id] })),
    [],
  );

  // PR 7e-1 (the user's answer 8): the light logo's colors (or the dark one's), read once it is shown.
  const logo = images.logo_light ?? images.logo_dark;
  const logoUrl = logo?.url ?? null;
  useEffect(() => {
    if (logoUrl === null) return;
    let current = true;
    void logoPaletteOf(logoUrl).then((palette) => {
      if (current) setLogoRead({ url: logoUrl, palette });
    });
    return () => {
      current = false;
    };
  }, [logoUrl]);
  // Only the shown logo's colors: a removed or replaced logo's are not offered.
  const logoPalette = logoRead !== null && logoRead.url === logoUrl ? logoRead.palette : null;
  const fromLogo = useMemo(
    () => (logoPalette === null ? { primary: [], secondary: [] } : logoSuggestions(preset, logoPalette)),
    [preset, logoPalette],
  );

  // PR 7f-2: the draft's Glass background for the preview, read while its link is fresh. Without it (none, still
  // loading, or a read that failed) the preview shows the theme's gradient, as the app does without the image.
  // Only who can edit is shown the preview, so only they read the image.
  const glassUrl = canEdit ? (images.glass_background?.url ?? null) : null;
  useEffect(() => {
    if (glassUrl === null) return;
    let current = true;
    let blob: string | null = null;
    const reading = new AbortController();
    // A read that failed is said under the preview's heading (previewGlassFailed): the field above may well show
    // the image while the samples show the gradient. A read that was dropped (the image changed, the page was
    // left) says nothing.
    const failed = () => {
      if (current) setGlassRead({ url: glassUrl, blob: null });
    };
    void fetch(glassUrl, { credentials: "same-origin", signal: reading.signal })
      .then(async (response) => {
        if (!response.ok) return failed();
        const body = await response.blob();
        // A session that ended since the page was drawn is sent to /login, which answers 200 with a page.
        if (!body.type.startsWith("image/")) return failed();
        if (!current) return;
        blob = URL.createObjectURL(body);
        setGlassRead({ url: glassUrl, blob });
      })
      .catch(failed);
    return () => {
      current = false;
      reading.abort();
      if (blob !== null) URL.revokeObjectURL(blob);
    };
  }, [glassUrl]);
  // Only the shown image's read: a removed or replaced image's is not drawn, and its failure is not said.
  const glassShown = glassRead !== null && glassRead.url === glassUrl ? glassRead : null;
  const glassPhoto = glassShown?.blob ?? null;
  const glassFailed = glassShown !== null && glassShown.blob === null;

  // Only what passes is drawn: a primary under 3:1 is left out, as a page leaves out a stored one that no longer passes.
  const preview = useMemo(() => {
    const branded = brandedPreset(preset, usableBrand(preset, { primary: form.primary, secondary: form.secondary, font: form.font }).brand);
    const sans = FONT_STACKS[branded.font];
    const heading = FONT_STACKS[branded.headingFont ?? branded.font];
    // PR 7f-2: Glass's layer shows in light and dark only; in high contrast Glass is solid.
    const glass = preset.id === "glass";
    return [
      { key: "light", label: t.previewModes.light, colors: paintedColors(branded, "light"), scheme: "light" as const, glass },
      { key: "dark", label: t.previewModes.dark, colors: paintedColors(branded, "dark"), scheme: "dark" as const, glass },
      {
        key: "more-light",
        label: t.previewModes.moreLight,
        colors: deriveHighContrast(branded.light.colors, branded.contrastOverrides?.light),
        scheme: "light" as const,
        glass: false,
      },
      {
        key: "more-dark",
        label: t.previewModes.moreDark,
        colors: deriveHighContrast(branded.dark.colors, branded.contrastOverrides?.dark),
        scheme: "dark" as const,
        glass: false,
      },
    ].map((mode) => ({ ...mode, style: previewStyle(mode.colors, sans, heading, mode.scheme) }));
  }, [preset, form.primary, form.secondary, form.font]);

  // PR 7e-2a (the user's answer 2 of PR 7e-2): with one logo only, the bar uses it where its color asks for the other.
  const barLogoMissing = useMemo((): "light" | "dark" | null => {
    const light = images.logo_light !== null;
    const dark = images.logo_dark !== null;
    if (light === dark) return null;
    const missing = light ? "dark" : "light";
    return preview.some((mode) => barLogoVariant(mode.colors.header) === missing) ? missing : null;
  }, [images.logo_light, images.logo_dark, preview]);

  function setPrimary(value: string | null) {
    setForm((f) => ({ ...f, primary: value }));
    setPrimaryText(value ?? "");
  }

  function setSecondary(value: string | null) {
    setForm((f) => ({ ...f, secondary: value }));
    setSecondaryText(value ?? "");
  }

  function typeColor(text: string, setText: (v: string) => void, role: "primary" | "secondary") {
    setText(text);
    const value = normalizeHex(text);
    if (value === "") setForm((f) => ({ ...f, [role]: null }));
    else if (isBrandHex(value)) setForm((f) => ({ ...f, [role]: value }));
  }

  function toggleAdvanced() {
    // Hidden again, a field left half typed goes back to the color in use, so nothing hidden stays marked.
    if (advanced) {
      setPrimaryText(form.primary ?? "");
      setSecondaryText(form.secondary ?? "");
    }
    setAdvanced(!advanced);
  }

  function discardChanges() {
    setForm(saved);
    setPrimaryText(saved.primary ?? "");
    setSecondaryText(saved.secondary ?? "");
    // A screen out of date keeps saying why, beside «Cargar la versión vigente» (PR 7e-2a).
    if (!stale) setError(null);
  }

  async function run(kind: Pending, action: () => Promise<ThemeActionResult>) {
    setPending(kind);
    setError(null);
    // PR 7e-1: an answer that never came may hide a write that was done: said so, with the theme as it is now.
    const result: ThemeActionResult = await action().catch(() => ({ success: false as const, error: t.errors.uncertain, stale: true as const }));
    if (result.success) {
      fullReload(result.data.message);
      return;
    }
    if (result.stale) setStale(true);
    setError(result.error);
    setPending(null);
    setDialog(null);
  }

  /** An image write answered: the draft and the images as they are now, or the screen marked out of date. */
  function adoptImage(space: ThemeImageSpace, result: ThemeImageActionResult) {
    if (result.success) {
      setStamp(result.data.draft);
      setImages((current) => ({ ...current, [space]: result.data.image }));
      setError(null);
    } else if (result.stale) {
      // Said again beside «Cargar la versión vigente», so the alert is never the button alone.
      setStale(true);
      setError(result.error);
    }
  }

  const columns: Column<ThemeVersionView>[] = [
    { key: "version", header: t.columns.version, cell: (row) => row.version },
    {
      key: "preset",
      header: t.columns.preset,
      cell: (row) => (
        <>
          {row.presetLabel}
          {row.brand !== null && <span className="block text-xs text-fg-muted">{row.brand}</span>}
          {row.restoredFrom !== null && <span className="block text-xs text-fg-muted">{t.restoredFrom(row.restoredFrom)}</span>}
        </>
      ),
    },
    { key: "login-brand", header: t.columns.loginBrand, cell: (row) => (row.loginBrand ? t.yes : t.no) },
    { key: "status", header: t.columns.status, cell: (row) => t.statusNames[row.status] },
    { key: "date", header: t.columns.date, cell: (row) => row.when },
  ];
  if (canEdit) {
    columns.push({
      key: "actions",
      header: t.columns.actions,
      action: true,
      cell: (row) =>
        row.status === "retired" ? (
          <Button variant="secondary" disabled={busy} onClick={() => setDialog({ kind: "restore", id: row.id, version: row.version })}>
            {t.restore(row.version)}
          </Button>
        ) : null,
    });
  }

  const note = blocked ? "theme-brand-blocked" : dirty ? "theme-unsaved" : undefined;

  return (
    <div className="space-y-6">
      <section aria-labelledby="theme-published" data-glass-card className={CARD}>
        <h2 id="theme-published" className="text-base font-semibold text-fg">
          {t.publishedHeading}
        </h2>
        <div className="space-y-1 text-sm text-fg">
          <p>{published ? t.publishedStatus(published.version, published.presetLabel) : t.cleanStatus}</p>
          {published?.brand && <p className="text-fg-muted">{published.brand}</p>}
          <p className="text-fg-muted">{published?.loginBrand ? t.loginBrandOn : t.loginBrandOff}</p>
          {published && <p className="text-fg-muted">{published.files}</p>}
        </div>
        {canEdit && published && (
          <Button variant="secondary" disabled={busy} onClick={() => setDialog({ kind: "reset" })}>
            {t.reset}
          </Button>
        )}
      </section>

      {!canEdit && draft && (
        <section aria-labelledby="theme-draft" data-glass-card className={CARD}>
          <h2 id="theme-draft" className="text-base font-semibold text-fg">
            {t.draftHeading}
          </h2>
          <div className="space-y-1 text-sm text-fg">
            <p>{t.draftStatus(draft.version)}</p>
            <p className="text-fg-muted">
              {t.draftSummary(
                draft.presetId === "glass" ? t.presetWithVariant(draftLabel, t.glassVariants[draft.glassVariant].name) : draftLabel,
                draft.loginBrand,
              )}
            </p>
            {(draft.primary ?? draft.secondary ?? draft.font) !== null && (
              <p className="text-fg-muted">{t.brandSummary(draft.primary, draft.secondary, draft.font && t.fontNames[draft.font])}</p>
            )}
          </div>
        </section>
      )}

      {canEdit && (
        <section aria-labelledby="theme-draft" data-glass-card className={CARD}>
          <h2 id="theme-draft" className="text-base font-semibold text-fg">
            {t.draftHeading}
          </h2>
          <p className="text-sm text-fg-muted">{stamp ? t.draftStatus(stamp.version) : t.noDraft}</p>
          <fieldset aria-describedby="theme-preset-seen">
            <legend className="mb-1 text-sm font-medium text-fg-muted">{t.presetLegend}</legend>
            <p id="theme-preset-seen" className="mb-1 text-xs text-fg-subtle">
              <SeenIn>{t.seenIn.preset}</SeenIn>
            </p>
            {presets.map((p) => (
              <label key={p.id} className={OPTION}>
                <input
                  type="radio"
                  name="theme-preset"
                  value={p.id}
                  checked={form.presetId === p.id}
                  onChange={() => setForm((f) => ({ ...f, presetId: p.id }))}
                  className={RADIO}
                />
                <span>{p.label}</span>
              </label>
            ))}
          </fieldset>

          {/* PR 7f-3: only with Glass chosen. Each option is described by what it looks like. */}
          {preset.id === "glass" && (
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
                  <label className={OPTION}>
                    <input
                      type="radio"
                      name="theme-glass-variant"
                      value={variant}
                      checked={form.glassVariant === variant}
                      onChange={() => setForm((f) => ({ ...f, glassVariant: variant }))}
                      aria-describedby={`theme-glass-variant-${variant}`}
                      className={RADIO}
                    />
                    <span>{t.glassVariants[variant].name}</span>
                  </label>
                  <p id={`theme-glass-variant-${variant}`} className="pl-7 text-xs text-fg-subtle">
                    {t.glassVariants[variant].hint}
                  </p>
                </div>
              ))}
            </fieldset>
          )}

          <ColorChoice
            name="theme-primary"
            legend={t.primaryLegend}
            seenIn={t.seenIn.primary}
            hint={t.primaryHint}
            value={form.primary}
            options={primaryOptions}
            logoOptions={fromLogo.primary}
            onPick={setPrimary}
            problemId={primaryLow ? "theme-primary-problem" : undefined}
          />
          <div aria-live="polite" id="theme-primary-problem">
            {primaryLow && (
              <div className="flex flex-wrap items-center gap-3">
                <p className="text-sm text-danger-fg">{t.primaryLow}</p>
                {suggestion && (
                  <Button
                    variant="secondary"
                    disabled={busy}
                    onClick={() => {
                      // The message and this button go away: the focus moves to the color now checked, not to the page (WCAG 2.4.3).
                      flushSync(() => setPrimary(suggestion));
                      document.querySelector<HTMLInputElement>('input[name="theme-primary"]:checked')?.focus();
                    }}
                  >
                    {t.applySuggestion}
                  </Button>
                )}
              </div>
            )}
          </div>

          <ColorChoice
            name="theme-secondary"
            legend={t.secondaryLegend}
            seenIn={t.seenIn.secondary}
            hint={t.secondaryHint}
            value={form.secondary}
            options={secondaryOptions}
            logoOptions={fromLogo.secondary}
            onPick={setSecondary}
          />

          <fieldset aria-describedby="theme-font-seen theme-font-hint">
            <legend className="mb-1 text-sm font-medium text-fg-muted">{t.fontLegend}</legend>
            <p id="theme-font-seen" className="mb-1 text-xs text-fg-subtle">
              <SeenIn>{t.seenIn.font}</SeenIn>
            </p>
            <p id="theme-font-hint" className="mb-1 text-xs text-fg-subtle">
              {t.fontHint}
            </p>
            {[null, ...BRAND_FONTS].map((font) => (
              <label key={font ?? "preset"} className={OPTION}>
                <input
                  type="radio"
                  name="theme-font"
                  value={font ?? ""}
                  checked={form.font === font}
                  onChange={() => setForm((f) => ({ ...f, font }))}
                  className={RADIO}
                />
                <span>{font === null ? t.usePresetFont : t.fontNames[font]}</span>
              </label>
            ))}
          </fieldset>

          <div className="space-y-4">
            <Button variant="ghost" aria-expanded={advanced} aria-controls="theme-advanced" onClick={toggleAdvanced}>
              {t.advanced}
            </Button>
            <div id="theme-advanced" hidden={!advanced} className="space-y-4">
              <p className="text-xs text-fg-subtle">{t.advancedHint}</p>
              <InputField
                label={t.primaryHexLabel}
                hint={<SeenIn>{t.seenIn.primaryHex}</SeenIn>}
                value={primaryText}
                onChange={(e) => typeColor(e.target.value, setPrimaryText, "primary")}
                error={primaryTextBad ? t.hexFormat : null}
                autoComplete="off"
                spellCheck={false}
                maxLength={16}
              />
              <InputField
                label={t.secondaryHexLabel}
                hint={<SeenIn>{t.seenIn.secondaryHex}</SeenIn>}
                value={secondaryText}
                onChange={(e) => typeColor(e.target.value, setSecondaryText, "secondary")}
                error={secondaryTextBad ? t.hexFormat : null}
                autoComplete="off"
                spellCheck={false}
                maxLength={16}
              />
            </div>
          </div>

          <div className="space-y-1">
            <label className={OPTION}>
              <input
                type="checkbox"
                checked={form.loginBrand}
                onChange={(e) => setForm((f) => ({ ...f, loginBrand: e.target.checked }))}
                aria-describedby="theme-login-brand-seen theme-login-brand-hint"
                className={CHECK}
              />
              <span>{t.loginBrandLabel}</span>
            </label>
            <p id="theme-login-brand-seen" className="text-xs text-fg-subtle">
              <SeenIn>{t.seenIn.loginBrand}</SeenIn>
            </p>
            <p id="theme-login-brand-hint" className="text-xs text-fg-subtle">
              {t.loginBrandHint}
            </p>
          </div>

          {/* Always there, so the warning is announced when an image or a color makes it appear (WCAG 4.1.3). */}
          <div aria-live="polite">
            {barLogoMissing !== null && (
              <p className="text-sm text-warning-fg" data-bar-logo-fallback>
                {t.images.barLogoFallback(barLogoMissing)}
              </p>
            )}
          </div>

          <ThemeImages
            images={images}
            stamp={stamp}
            disabled={busy || stale}
            onBusy={setImageBusy}
            onResult={adoptImage}
            remove={actions.removeImage}
            grounds={{ light: preview[0]!.style, dark: preview[1]!.style }}
            reload={reloadButton}
          />

          <section aria-labelledby="theme-preview" className="space-y-3">
            <h3 id="theme-preview" className="text-sm font-semibold text-fg">
              {t.previewHeading}
            </h3>
            <p className="text-xs text-fg-subtle">
              {t.previewHint}
              {preset.id === "glass" && ` ${t.previewGlassHint}`}
              {/* Always there, so a read that failed is announced when it happens (WCAG 4.1.3). */}
              <span aria-live="polite">{preset.id === "glass" && glassFailed && ` ${t.previewGlassFailed}`}</span>
            </p>
            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
              {preview.map((mode) => (
                // A picture only (previewHint says so): hidden from assistive technology, not four empty figures.
                <figure key={mode.key} aria-hidden="true" className="space-y-1" data-theme-preview={mode.key}>
                  <figcaption className="text-xs text-fg-muted">{mode.label}</figcaption>
                  <PreviewSample style={mode.style} glass={mode.glass ? { photo: glassPhoto, variant: form.glassVariant } : null} />
                </figure>
              ))}
            </div>
          </section>

          <div className="flex flex-wrap items-center gap-3">
            {/* Marked or unsaved: aria-disabled, not disabled, so the button is still reached and says why it waits. */}
            <Button
              loading={pending === "save"}
              disabled={busy}
              aria-disabled={blocked || undefined}
              aria-describedby={blocked ? "theme-brand-blocked" : undefined}
              className="aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
              onClick={() => {
                if (blocked) return;
                void run("save", () =>
                  actions.save({ draft: stamp && { id: stamp.id, updatedAt: stamp.updatedAt }, ...form }),
                );
              }}
            >
              {t.save}
            </Button>
            {stamp && (
              <Button
                variant="secondary"
                disabled={busy}
                aria-disabled={dirty || blocked || undefined}
                aria-describedby={note}
                className="aria-disabled:cursor-not-allowed aria-disabled:opacity-50 aria-disabled:hover:bg-surface"
                onClick={() => {
                  if (!dirty && !blocked) setDialog({ kind: "publish" });
                }}
              >
                {t.publish}
              </Button>
            )}
            {discardable && (
              <Button variant="secondary" disabled={busy} onClick={discardChanges}>
                {t.discardChanges}
              </Button>
            )}
            {stamp && (
              <Button variant="secondary" disabled={busy} onClick={() => setDialog({ kind: "discard" })}>
                {t.discardDraft}
              </Button>
            )}
            {blocked && (
              <p id="theme-brand-blocked" className="basis-full text-sm text-fg-muted">
                {t.brandBlocked}
              </p>
            )}
            {!blocked && dirty && (
              <p id="theme-unsaved" className="basis-full text-sm text-fg-muted">
                {t.unsavedBeforePublish}
              </p>
            )}
          </div>
        </section>
      )}

      {(error || stale) && !dialog && (
        <div role="alert" data-glass-strip className="flex flex-wrap items-center gap-3">
          {error && (
            <p id="theme-error" className="text-sm text-danger-fg">
              {error}
            </p>
          )}
          {/* PR 7e-1: the theme as it is now, without a notice: the page itself says what changed. PR 7e-2a: it takes
              the focus after an image write found the screen out of date, so it is described by why. */}
          {stale && (
            <Button ref={reloadButton} variant="secondary" aria-describedby={error ? "theme-error" : undefined} onClick={() => fullReload()}>
              {t.errors.reloadCurrent}
            </Button>
          )}
        </div>
      )}

      <section aria-labelledby="theme-history" data-glass-strip className="space-y-3">
        <h2 id="theme-history" className="text-base font-semibold text-fg">
          {t.historyHeading}
        </h2>
        <Table caption={t.historyCaption} columns={columns} rows={[...history]} rowKey={(row) => row.id} empty={t.historyEmpty} />
      </section>

      <ConfirmDialog
        state={dialog}
        busy={busy}
        onClose={() => setDialog(null)}
        onConfirm={(state) => {
          if (state.kind === "publish" && stamp) {
            void run("publish", () => actions.publish({ id: stamp.id, updatedAt: stamp.updatedAt }));
          } else if (state.kind === "discard" && stamp) {
            void run("discard", () => actions.discard({ id: stamp.id, updatedAt: stamp.updatedAt }));
          } else if (state.kind === "restore") {
            void run("restore", () => actions.restore({ versionId: state.id, publishedId: published?.id ?? null }));
          } else if (state.kind === "reset" && published) {
            void run("reset", () => actions.reset({ publishedId: published.id }));
          }
        }}
      />
    </div>
  );
}

/**
 * One color role: the preset's own, eight suggestions that pass, the logo's colors (PR 7e-1) and the color in use
 * when it is none of them.
 */
function ColorChoice({
  name,
  legend,
  seenIn,
  hint,
  value,
  options,
  logoOptions,
  onPick,
  problemId,
}: {
  name: string;
  legend: string;
  /** PR 7g-1: where the color is seen. */
  seenIn: string;
  hint: string;
  value: string | null;
  options: readonly { id: string; hex: string; label: string }[];
  /** Colors taken from the logo, already passing; offered, never picked on their own. */
  logoOptions: readonly string[];
  onPick: (value: string | null) => void;
  /** The message of a choice that does not pass, read with the group (WCAG 3.3.1). */
  problemId?: string | undefined;
}) {
  const fromLogo = logoOptions.filter((hex) => !options.some((o) => o.hex === hex));
  const own = value !== null && isBrandHex(value) && !options.some((o) => o.hex === value) && !fromLogo.includes(value) ? value : null;
  return (
    <fieldset aria-describedby={[`${name}-seen`, `${name}-hint`, fromLogo.length > 0 ? `${name}-logo-hint` : null, problemId].filter(Boolean).join(" ")}>
      <legend className="mb-1 text-sm font-medium text-fg-muted">{legend}</legend>
      <p id={`${name}-seen`} className="mb-1 text-xs text-fg-subtle">
        <SeenIn>{seenIn}</SeenIn>
      </p>
      <p id={`${name}-hint`} className="mb-1 text-xs text-fg-subtle">
        {hint}
      </p>
      {/* PR 7e-1: where the logo's colors come from, while there are any. */}
      {fromLogo.length > 0 && (
        <p id={`${name}-logo-hint`} className="mb-1 text-xs text-fg-subtle">
          {t.images.fromLogoHint}
        </p>
      )}
      <div className="grid grid-cols-1 gap-x-4 sm:grid-cols-2 lg:grid-cols-3">
        <label className={OPTION}>
          <input type="radio" name={name} value="" checked={value === null} onChange={() => onPick(null)} className={RADIO} />
          <span>{t.usePresetColor}</span>
        </label>
        {options.map((o) => (
          <label key={o.id} className={OPTION}>
            <input type="radio" name={name} value={o.hex} checked={value === o.hex} onChange={() => onPick(o.hex)} className={RADIO} />
            {/* The color itself is decoration: the name says which one it is (WCAG 1.4.1). */}
            <span aria-hidden="true" className={SWATCH} style={{ backgroundColor: o.hex }} />
            <span>{o.label}</span>
          </label>
        ))}
        {fromLogo.map((hex, index) => (
          <label key={`logo-${hex}`} className={OPTION}>
            <input type="radio" name={name} value={hex} checked={value === hex} onChange={() => onPick(hex)} className={RADIO} />
            <span aria-hidden="true" className={SWATCH} style={{ backgroundColor: hex }} />
            {/* PR 7e-2a: the name is the color's place; its hex is shown for who wants it, not read out. */}
            <span>
              {t.images.fromLogoColor(index + 1)} <span aria-hidden="true" className="text-fg-muted">{hex}</span>
            </span>
          </label>
        ))}
        {own !== null && (
          <label className={OPTION}>
            <input type="radio" name={name} value={own} checked onChange={() => onPick(own)} className={RADIO} />
            <span aria-hidden="true" className={SWATCH} style={{ backgroundColor: own }} />
            <span>{t.customColor(own)}</span>
          </label>
        )}
      </div>
    </fieldset>
  );
}

/** The --theme-* variables of one mode on the preview's own box: every token, so nothing of the page's theme leaks in. */
function previewStyle(colors: ColorSet, sans: string, heading: string, scheme: "light" | "dark"): CSSProperties {
  const vars: Record<string, string> = { colorScheme: scheme, "--theme-font-sans": sans, "--theme-font-heading": heading };
  for (const token of COLOR_TOKENS) vars[`--theme-${token}`] = colors[token];
  return vars as CSSProperties;
}

/**
 * A header bar, a heading, text with a link and a button: inert, it is a picture of the theme, not a control.
 * PR 7f-2: with `glass`, the body lies on Glass's layer (globals.css, [data-glass-preview]): the background (the
 * draft's image in `photo`, over the gradient) under its veil, and the pane over a blurred copy. The body keeps its
 * solid surface under them, which is what shows when the layer is off for the person looking at it.
 * PR 7f-3: in «Tarjetas» and «Intenso» there is no pane under the body: the title lies on a strip and the text, with
 * its button, in a glass card, over the blurred background; with the layer off, a solid card on the canvas.
 */
function PreviewSample({ style, glass }: { style: CSSProperties; glass: { photo: string | null; variant: GlassVariant } | null }) {
  const s = t.previewSample;
  const photo = glass === null || glass.photo === null ? undefined : ({ "--glass-photo": cssUrl(glass.photo) } as CSSProperties);
  const cards = glass !== null && glass.variant !== "panel";
  const title = <p className="text-sm font-semibold text-fg [font-family:var(--theme-font-heading)]">{s.title}</p>;
  const body = (
    <>
      <p className="text-sm text-fg-muted">
        {s.body} <span className="text-accent-fg underline">{s.link}</span>.
      </p>
      <span className="inline-flex rounded-md bg-accent px-3 py-1 text-sm font-medium text-on-accent">{s.button}</span>
    </>
  );
  return (
    <div
      inert
      style={style}
      data-glass-preview={glass === null ? undefined : ""}
      data-glass-preview-variant={glass?.variant}
      className="overflow-hidden rounded-lg border border-line bg-canvas font-sans text-fg"
    >
      <div className="flex items-center justify-between gap-2 bg-header px-3 py-2 text-on-header">
        <span className="text-sm font-semibold">{s.app}</span>
        <span className="rounded-md border border-header-control px-2 py-0.5 text-xs">⌘K</span>
      </div>
      <div className={cards ? "relative bg-canvas" : "relative bg-surface"}>
        {glass !== null && (
          <div data-glass-preview-backdrop>
            <div data-glass-preview-image style={photo} />
            <div data-glass-preview-veil />
            {!cards && (
              <div data-glass-preview-frost>
                <div data-glass-preview-image style={photo} />
                <div data-glass-preview-veil />
                <div data-glass-preview-pane />
              </div>
            )}
          </div>
        )}
        {/* After the layer and positioned, so it paints over it; with «Panel», inside the pane (0.5rem in). */}
        {cards ? (
          <div className="relative space-y-5 p-5">
            <div data-glass-preview-strip>{title}</div>
            <div data-glass-preview-card className="space-y-2 rounded-lg border border-line p-3">
              {body}
            </div>
          </div>
        ) : (
          <div className={`relative space-y-2 ${glass === null ? "p-3" : "p-5"}`}>
            {title}
            {body}
          </div>
        )}
      </div>
    </div>
  );
}

function ConfirmDialog({
  state,
  busy,
  onClose,
  onConfirm,
}: {
  state: DialogState;
  busy: boolean;
  onClose: () => void;
  onConfirm: (state: NonNullable<DialogState>) => void;
}) {
  // PR 7e-1: while the dialog closes, it keeps the text it was opened with, not the publish dialog's.
  const [shown, setShown] = useState<NonNullable<DialogState> | null>(state);
  if (state !== null && state !== shown) setShown(state);
  const view = state ?? shown;
  const text =
    view?.kind === "restore"
      ? { ...t.restoreDialog, title: t.restoreDialog.title(view.version) }
      : view?.kind === "reset"
        ? t.resetDialog
        : view?.kind === "discard"
          ? t.discardDialog
          : t.publishDialog;
  return (
    <Dialog open={state !== null} onClose={onClose} title={text.title} busy={busy}>
      <div className="space-y-5">
        <p className="text-sm text-fg-muted">{text.body}</p>
        <div className="flex flex-wrap gap-3 pt-1">
          <Button
            variant={view?.kind === "reset" || view?.kind === "discard" ? "danger" : "primary"}
            className="flex-1"
            loading={busy}
            onClick={() => state && onConfirm(state)}
          >
            {text.submit}
          </Button>
          <Button variant="secondary" onClick={onClose} disabled={busy}>
            {t.cancel}
          </Button>
        </div>
      </div>
    </Dialog>
  );
}

/** The logo's colors, read from its pixels (logo-colors.ts); none when the image cannot be read. */
async function logoPaletteOf(url: string): Promise<string[]> {
  try {
    const img = new Image();
    img.src = url;
    await img.decode();
    const side = 64;
    const canvas = document.createElement("canvas");
    canvas.width = side;
    canvas.height = side;
    const context = canvas.getContext("2d", { willReadFrequently: true });
    if (!context) return [];
    context.drawImage(img, 0, 0, side, side);
    return paletteOf(context.getImageData(0, 0, side, side).data);
  } catch {
    // Only suggestions: without them the editor offers its own.
    return [];
  }
}
