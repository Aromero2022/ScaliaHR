"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { SeenIn } from "@/components/seen-in";
import { GlassVariantChoice, PrimaryProblem, THEME_CHECK, THEME_OPTION, THEME_RADIO } from "@/components/theme-choices";
import { ThemeConfirmDialog, type ThemeDialogState } from "@/components/theme-confirm";
import { ThemeImages } from "@/components/theme-images";
import type { ThemeActions } from "@/components/theme-manager";
import { ThemePalettes, usePaletteChoice } from "@/components/theme-palettes";
import { AppSample, LoginSample, type SampleCompany, type SampleDevice, type SampleMode, StyleSample } from "@/components/theme-samples";
import { Button, ButtonLink } from "@/components/ui/button";
import { useGlassPhoto } from "@/components/use-glass-photo";
import { messages } from "@/lib/i18n/es-MX";
import { fullNavigate, fullReload } from "@/lib/navigation/full-reload";
import { barLogoVariant } from "@/lib/theme/bar-logo";
import { brandedPreset, brandProblems, suggestPrimary, usableBrand } from "@/lib/theme/brand";
import { paintedColors, withGlassVariant } from "@/lib/theme/glass-variant";
import { THEME_IMAGE_SPACES, type ThemeImageSpace } from "@/lib/theme/image-spaces";
import { sampleStyle } from "@/lib/theme/preview-style";
import { formOf, sameForm, type ThemeForm } from "@/lib/theme/theme-form";
import type { ThemeDraftStamp, ThemeImageActionResult, ThemeImageView } from "@/lib/theme/theme-input";
import type { ThemePreset } from "@/lib/theme/tokens";

// D18, D40 (Phase 11, PR 7g-3, the user's answers of 2026-12-25 and
// 2026-12-26): the assistant of «Tema», three steps for a person without
// technical experience: the logo, with its colors, the style, and a review
// that publishes.
//
// It writes the company's one draft with «Tema»'s own actions, so every rule
// is the server's and the database's. Each «Siguiente» saves what changed and
// keeps the draft the save answers, but for a color that falls short, which
// waits for step 2; an image saves itself (theme-images.tsx).
// Leaving keeps the draft, unpublished, and the assistant always starts again
// at step 1 with what was saved. «Atrás» saves nothing and loses nothing.
//
// The colors stay as they are until a palette is picked (PR 7g-4,
// theme-palettes.tsx). A company's own color, or a palette's with «Intenso»,
// may still fall short with another style: said in step 2, with «Aplicar
// sugerencia», and it blocks «Siguiente» there, as in «Tema».
//
// A refusal because the screen is out of date, or a write whose answer was
// lost, offers «Cargar la versión vigente» and blocks every write until then,
// as in «Tema». Publishing says which version the screen saw published, so
// another person's publication is refused, not replaced. The logos and
// backgrounds of the pictures are read once, while their signed links are
// fresh, since step 3 may open many minutes later.
const t = messages.themeManager;
const a = t.assistant;

/** The images «Tema» changes and the assistant does not: named before publishing when they differ from the theme in use. */
const ELSEWHERE = THEME_IMAGE_SPACES.filter((space): space is Exclude<ThemeImageSpace, "logo_light" | "logo_dark"> => space !== "logo_light" && space !== "logo_dark");

type Step = "logo" | "style" | "review";
const STEPS: readonly Step[] = ["logo", "style", "review"];

export interface ThemeAssistantProps {
  actions: Pick<ThemeActions, "save" | "publish" | "discard" | "removeImage">;
  /** The six presets, as data (D40). */
  presets: readonly ThemePreset[];
  /** The company's name, for the pictures. */
  company: string;
  published: (ThemeForm & { id: string; images: Readonly<Record<ThemeImageSpace, { sha256: string } | null>> }) | null;
  draft: (ThemeForm & ThemeDraftStamp) | null;
  /** The draft's images, or the published version's, with signed links. */
  images: Readonly<Record<ThemeImageSpace, ThemeImageView | null>>;
  /** The company has published a theme at some time, even if it went back to Scalia's. */
  everPublished: boolean;
}

export function ThemeAssistant({ actions, presets, company, published: shownPublished, draft, images: shownImages, everPublished }: ThemeAssistantProps) {
  const [step, setStep] = useState<Step>("logo");
  // As the screen opened, like the form and the images: if the page is drawn again underneath, another person's publication is not taken for one this person saw.
  const [published] = useState(shownPublished);
  const [saved, setSaved] = useState(() => formOf(draft ?? published));
  const [form, setForm] = useState(saved);
  /** «Dejar los colores como están»: the ones there were when the screen opened, whatever is saved later. */
  const [opening] = useState(saved);
  const [stamp, setStamp] = useState<ThemeDraftStamp | null>(draft && { id: draft.id, updatedAt: draft.updatedAt, version: draft.version });
  const [images, setImages] = useState(shownImages);
  const [darkLogo, setDarkLogo] = useState(shownImages.logo_dark !== null);
  const [device, setDevice] = useState<SampleDevice>("computer");
  const [mode, setMode] = useState<SampleMode>("light");
  const [writing, setWriting] = useState(false);
  const [imageBusy, setImageBusy] = useState(false);
  const [dialog, setDialog] = useState<ThemeDialogState>(null);
  const [error, setError] = useState<string | null>(null);
  const [stale, setStale] = useState(false);
  const reloadButton = useRef<HTMLButtonElement>(null);
  const title = useRef<HTMLHeadingElement>(null);
  const forward = useRef<HTMLButtonElement>(null);
  /** The step where the current sequence of clicks began. */
  const clickedIn = useRef(step);
  const busy = writing || imageBusy;

  // Each change of step puts the focus on its title, which says which step it is (WCAG 2.4.3); not the first one.
  const shownStep = useRef(step);
  useEffect(() => {
    if (shownStep.current === step) return;
    shownStep.current = step;
    title.current?.focus();
  }, [step]);

  const looks = useMemo(
    () =>
      presets.map((plain) => {
        const preset = withGlassVariant(plain, form.glassVariant);
        return brandedPreset(preset, usableBrand(preset, { primary: form.primary, secondary: form.secondary, font: form.font }).brand);
      }),
    [presets, form.glassVariant, form.primary, form.secondary, form.font],
  );
  const look = looks.find((p) => p.id === form.presetId) ?? looks[0]!;
  const chosen = withGlassVariant(presets.find((p) => p.id === form.presetId) ?? presets[0]!, form.glassVariant);
  const primaryLow = brandProblems(chosen, { primary: form.primary, secondary: form.secondary, font: form.font }).includes("primary");
  const suggestion = primaryLow && form.primary !== null ? suggestPrimary(chosen, form.primary) : null;

  const lightLogo = useSampleImage(images.logo_light);
  const darkLogoShown = useSampleImage(images.logo_dark);
  const loginBackground = useSampleImage(images.login_background);
  const { photo: glassPhoto, failed: glassFailed } = useGlassPhoto(images.glass_background?.url ?? null);
  const pictured: SampleCompany = { name: company, light: lightLogo, dark: darkLogoShown, loginBackground: loginBackground?.src ?? null, glassPhoto };
  // Step 1 is drawn again when one comes back to it, maybe long after the links expired: it shows the copies too.
  const fields = {
    ...images,
    logo_light: images.logo_light && lightLogo && { ...images.logo_light, url: lightLogo.src },
    logo_dark: images.logo_dark && darkLogoShown && { ...images.logo_dark, url: darkLogoShown.src },
  };
  const palettes = usePaletteChoice({ presets, light: lightLogo, dark: darkLogoShown, opening, form, onPick: (colors) => setForm((f) => ({ ...f, ...colors })) });
  const pictureFailed = [lightLogo, darkLogoShown, step === "review" && form.loginBrand ? loginBackground : null].some((image) => image?.failed);
  // With one logo only, the bar uses it where its color asks for the other: said in either mode, as «Tema» does.
  const barLogoMissing =
    images.logo_light === null && images.logo_dark === null
      ? undefined
      : (["light", "dark"] as const).map((shown) => barLogoVariant(paintedColors(look, shown).header)).find((logo) => images[`logo_${logo}`] === null);

  const changed = !sameForm(form, saved);
  // With nothing to publish the last step says so; a company that never published may publish Clean as it is.
  const publishable = stamp !== null || changed || !everPublished;

  function refused(result: { error: string; stale?: true }) {
    flushSync(() => {
      if (result.stale) setStale(true);
      setError(result.error);
      setWriting(false);
      setDialog(null);
    });
    // The button that started the write lost the focus while it waited (WCAG 2.4.3); a dialog gives it back itself.
    if (result.stale) reloadButton.current?.focus();
    else if (document.activeElement === document.body) forward.current?.focus();
  }

  /** The draft with what the screen holds, saved if it is not yet; null once a refusal has been said. */
  async function savedDraft(): Promise<ThemeDraftStamp | null> {
    if (stamp !== null && !changed) return stamp;
    const result = await actions.save({ draft: stamp && { id: stamp.id, updatedAt: stamp.updatedAt }, ...form }).catch(lost);
    if (!result.success) {
      refused(result);
      return null;
    }
    setSaved(form);
    setStamp(result.data.draft);
    return result.data.draft;
  }

  async function next() {
    // What was said in one step is not left standing in another.
    setError(null);
    // A color that falls short waits for step 2, which says it and offers the suggestion.
    if (changed && !primaryLow) {
      setWriting(true);
      if ((await savedDraft()) === null) return;
      setWriting(false);
    }
    setStep(step === "logo" ? "style" : "review");
  }

  async function publish() {
    setWriting(true);
    setError(null);
    const ready = await savedDraft();
    if (ready === null) return;
    const result = await actions.publish({ id: ready.id, updatedAt: ready.updatedAt, publishedId: published?.id ?? null }).catch(lost);
    if (result.success) fullNavigate("/admin-center/theme", result.data.message);
    else refused(result);
  }

  async function startOver(from: ThemeDraftStamp) {
    setWriting(true);
    setError(null);
    const result = await actions.discard({ id: from.id, updatedAt: from.updatedAt }).catch(lost);
    if (result.success) fullReload(result.data.message);
    else refused(result);
  }

  /** An image write answered: the draft and the images as they are now, or the screen marked out of date. */
  function adoptImage(space: ThemeImageSpace, result: ThemeImageActionResult) {
    if (result.success) {
      setStamp(result.data.draft);
      setImages((current) => ({ ...current, [space]: result.data.image }));
      setError(null);
    } else if (result.stale) {
      setStale(true);
      setError(result.error);
    }
  }

  const elsewhere = ELSEWHERE.filter((space) => images[space]?.sha256 !== published?.images[space]?.sha256);
  const nowOther = [
    ...(form.font !== (published?.font ?? null) ? [a.review.items.font] : []),
    ...elsewhere.filter((space) => images[space] !== null).map((space) => a.review.items[space]),
  ];
  const nowGone = elsewhere.filter((space) => images[space] === null).map((space) => a.review.items[space]);

  return (
    <div className="space-y-section">
      <section
        aria-labelledby="assistant-step"
        data-glass-card
        className="space-y-5 rounded-xl border border-line bg-surface p-4 sm:p-card"
        onClickCapture={(e) => {
          // The second click of a double click on «Siguiente» or «Atrás» lands on whatever the new step has there: it does nothing.
          if (e.detail < 2) clickedIn.current = step;
          else if (clickedIn.current !== step) {
            e.preventDefault();
            e.stopPropagation();
          }
        }}
      >
        <h2 id="assistant-step" ref={title} tabIndex={-1} className="rounded-md text-lg font-semibold text-fg">
          {messages.personalInfoForm.stepTitle(STEPS.indexOf(step) + 1, STEPS.length, a.steps[step])}
        </h2>

        {step === "logo" && (
          <>
            {draft && stamp && (
              <div className="flex flex-wrap items-center gap-3 rounded-lg bg-surface-muted p-3">
                <p className="text-sm text-fg">{a.draftFound(draft.version)}</p>
                <Button variant="secondary" disabled={busy || stale} onClick={() => setDialog({ kind: "discard" })}>
                  {a.startOver}
                </Button>
              </div>
            )}
            <ThemeImages
              images={fields}
              stamp={stamp}
              disabled={busy || stale}
              onBusy={setImageBusy}
              onResult={adoptImage}
              remove={actions.removeImage}
              grounds={{ light: sampleStyle(look, "light"), dark: sampleStyle(look, "dark") }}
              reload={reloadButton}
              only={{ spaces: darkLogo ? ["logo_light", "logo_dark"] : ["logo_light"], heading: a.logo.heading, intro: a.logo.intro }}
            />
            {!darkLogo && (
              <Button
                variant="secondary"
                onClick={() => {
                  // This button goes away: the focus moves to the field it opened, which has a name (WCAG 2.4.3).
                  flushSync(() => setDarkLogo(true));
                  document.querySelector<HTMLElement>('[data-theme-image="logo_dark"]')?.focus();
                }}
              >
                {a.logo.addDark}
              </Button>
            )}
            <ThemePalettes
              choice={palettes}
              preset={presets.find((p) => p.id === form.presetId) ?? presets[0]!}
              font={form.font}
              bar={paintedColors(look, "light").header}
              company={pictured}
              disabled={busy}
            />
          </>
        )}

        {step === "style" && (
          <>
            <fieldset aria-describedby="assistant-style-hint">
              <legend className="sr-only">{t.presetLegend}</legend>
              <p id="assistant-style-hint" className="mb-3 text-sm text-fg-muted">
                {a.style.hint}
              </p>
              <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
                {looks.map((preset) => (
                  <label key={preset.id} className="cursor-pointer rounded-xl border-2 border-control p-2 has-[:checked]:border-accent-fg">
                    <StyleSample preset={preset} variant={form.glassVariant} company={pictured} />
                    <span className={THEME_OPTION}>
                      <input
                        type="radio"
                        name="assistant-style"
                        value={preset.id}
                        checked={form.presetId === preset.id}
                        disabled={busy}
                        onChange={() => setForm((f) => ({ ...f, presetId: preset.id }))}
                        aria-describedby={`assistant-style-${preset.id}`}
                        className={THEME_RADIO}
                      />
                      <span>{preset.label}</span>
                    </span>
                    <span id={`assistant-style-${preset.id}`} hidden>
                      {a.style.looks[preset.id]}
                    </span>
                  </label>
                ))}
              </div>
            </fieldset>
            {form.presetId === "glass" && (
              <GlassVariantChoice value={form.glassVariant} disabled={busy} onPick={(glassVariant) => setForm((f) => ({ ...f, glassVariant }))} />
            )}
            <PrimaryProblem
              id="assistant-primary-problem"
              low={primaryLow}
              text={a.style.primaryLow}
              suggestion={suggestion}
              disabled={busy}
              onApply={(primary) => {
                flushSync(() => setForm((f) => ({ ...f, primary })));
                document.querySelector<HTMLInputElement>('input[name="assistant-style"]:checked')?.focus();
              }}
            />
          </>
        )}

        {step === "review" && (
          <>
            <p className="text-sm text-fg-muted">{a.review.hint}</p>
            <p className="sr-only">{a.review.shown(form.presetId === "glass" ? `${look.label}, ${t.glassVariants[form.glassVariant].name}` : look.label)}</p>
            <div className="flex flex-wrap gap-x-10 gap-y-3">
              <Switch legend={a.review.device} name="assistant-device" labels={a.review.devices} value={device} onPick={setDevice} />
              <Switch legend={a.review.mode} name="assistant-mode" labels={a.review.modes} value={mode} onPick={setMode} />
            </div>
            <div className="grid grid-cols-1 items-start gap-section md:grid-cols-2">
              <Shot name={a.review.screens.login} device={device}>
                {form.loginBrand ? (
                  // The login keeps Glass's own colors, whatever its variant.
                  <LoginSample preset={{ ...look, intense: undefined }} company={pictured} mode={mode} device={device} />
                ) : (
                  <LoginSample preset={presets.find((p) => p.id === "clean")!} company={null} mode={mode} device={device} />
                )}
              </Shot>
              <div className="space-y-1">
                <label className={THEME_OPTION}>
                  <input
                    type="checkbox"
                    checked={form.loginBrand}
                    disabled={busy}
                    onChange={(e) => setForm((f) => ({ ...f, loginBrand: e.target.checked }))}
                    aria-describedby="assistant-login-brand"
                    className={THEME_CHECK}
                  />
                  <span>{t.loginBrandLabel}</span>
                </label>
                <p id="assistant-login-brand" className="text-xs text-fg-subtle">
                  <SeenIn>{a.review.loginBrandHint}</SeenIn>
                </p>
              </div>
              {(["home", "form"] as const).map((screen) => (
                <Shot key={screen} name={a.review.screens[screen]} device={device}>
                  <AppSample screen={screen} preset={look} variant={form.glassVariant} company={pictured} mode={mode} device={device} />
                </Shot>
              ))}
            </div>
          </>
        )}

        {/* Always there, so what a choice makes appear is announced (WCAG 4.1.3). */}
        <div aria-live="polite" className="space-y-2">
          {step === "review" && !publishable && <p className="text-sm text-fg">{a.review.noChanges}</p>}
          {step === "review" && barLogoMissing && <p className="text-sm text-warning-fg">{t.images.barLogoFallback(barLogoMissing)}</p>}
          {step !== "logo" && form.presetId === "glass" && glassFailed && <p className="text-sm text-fg-muted">{t.previewGlassFailed}</p>}
          {pictureFailed && <p className="text-sm text-fg-muted">{a.imagesFailed}</p>}
        </div>

        <div className="flex flex-wrap items-center gap-3">
          {step !== "logo" && (
            <Button
              variant="secondary"
              disabled={busy}
              onClick={() => {
                if (!stale) setError(null);
                setStep(step === "review" ? "style" : "logo");
              }}
            >
              {a.previous}
            </Button>
          )}
          {step === "review" ? (
            publishable ? (
              <Button ref={forward} disabled={busy || stale} onClick={() => setDialog({ kind: "publish" })}>
                {t.publish}
              </Button>
            ) : (
              <ButtonLink variant="secondary" href="/admin-center/theme">
                {a.back}
              </ButtonLink>
            )
          ) : (
            <Button
              ref={forward}
              loading={writing}
              disabled={busy || stale}
              // aria-disabled, not disabled: still reached, and it says why it waits.
              aria-disabled={(step === "style" && primaryLow) || undefined}
              aria-describedby={step === "style" && primaryLow ? "assistant-primary-problem" : undefined}
              className="aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
              onClick={() => {
                if (step === "logo" || !primaryLow) void next();
              }}
            >
              {a.next}
            </Button>
          )}
        </div>
      </section>

      {(error || stale) && !dialog && (
        <div role="alert" data-glass-strip className="flex flex-wrap items-center gap-3">
          {error && (
            <p id="assistant-error" className="text-sm text-danger-fg">
              {error}
            </p>
          )}
          {stale && (
            <Button ref={reloadButton} variant="secondary" aria-describedby={error ? "assistant-error" : undefined} onClick={() => fullReload()}>
              {t.errors.reloadCurrent}
            </Button>
          )}
        </div>
      )}

      <ThemeConfirmDialog
        state={dialog}
        replaces={published !== null}
        busy={writing}
        onClose={() => setDialog(null)}
        onConfirm={(state) => {
          if (state.kind === "publish") void publish();
          else if (state.kind === "discard" && stamp) void startOver(stamp);
        }}
      >
        {nowOther.length > 0 && <p>{a.review.alsoChanges(nowOther.join(", "))}</p>}
        {nowGone.length > 0 && <p>{a.review.alsoRemoved(nowGone.join(", "))}</p>}
      </ThemeConfirmDialog>
    </div>
  );
}

/** An answer that never came may hide a write that was done: said so, with the theme as it is now. */
const lost = () => ({ success: false as const, error: t.errors.uncertain, stale: true as const });

/** An image of the draft for the pictures: its own copy once read, its signed link until then (and if that read fails). */
function useSampleImage(image: ThemeImageView | null) {
  const { photo, failed } = useGlassPhoto(image?.url ?? null);
  return image && { src: photo ?? image.url, copy: photo, width: image.width, height: image.height, failed };
}

/** A picture and its name: hidden from assistive technology, which hears what they are from the step's text. */
function Shot({ name, device, children }: { name: string; device: SampleDevice; children: React.ReactNode }) {
  return (
    <figure aria-hidden="true" className={`space-y-1 ${device === "phone" ? "w-full max-w-60" : ""}`}>
      <figcaption className="text-xs text-fg-muted">{name}</figcaption>
      {children}
    </figure>
  );
}

/** Which picture is shown: a pair of options, one always chosen. */
function Switch<T extends string>({ legend, name, labels, value, onPick }: { legend: string; name: string; labels: Readonly<Record<T, string>>; value: T; onPick: (value: T) => void }) {
  return (
    <fieldset>
      <legend className="text-sm font-medium text-fg-muted">{legend}</legend>
      <div className="flex gap-5">
        {(Object.keys(labels) as T[]).map((option) => (
          <label key={option} className={THEME_OPTION}>
            <input type="radio" name={name} value={option} checked={value === option} onChange={() => onPick(option)} className={THEME_RADIO} />
            <span>{labels[option]}</span>
          </label>
        ))}
      </div>
    </fieldset>
  );
}
