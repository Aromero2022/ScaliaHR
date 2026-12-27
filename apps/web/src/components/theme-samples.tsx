"use client";

import type { CSSProperties, ReactNode } from "react";
import { GlassPreviewBackdrop } from "@/components/glass-preview-backdrop";
import { BrandMark as LoginMark, LoginBackground } from "@/components/login-brand";
import { BrandMark as BarMark } from "@/components/navigation/brand-mark";
import { messages } from "@/lib/i18n/es-MX";
import type { BarBrand } from "@/lib/theme/bar-brand-view";
import { barLogoVariant } from "@/lib/theme/bar-logo";
import { type GlassVariant, paintedColors } from "@/lib/theme/glass-variant";
import { sampleStyle } from "@/lib/theme/preview-style";
import type { ThemePreset } from "@/lib/theme/tokens";

// D18, D40 (Phase 11, PR 7g-3): the pictures of the assistant: a card of each
// style (step 2) and three simulated screens, the login, the home and a form
// (step 3). They are drawn with the theme's own variables (preview-style.ts),
// so nothing of the page's theme reaches them, and with the company's real
// logo and name; every figure is invented and no person is named. They are
// inert and hidden from assistive technology: the assistant says in words what
// each one is.
//
// The logo is the one the app would show: the bar picks it by its own color
// (bar-logo.ts) and the login by its mode, each with the other when one is
// missing, and with none both keep Scalia's mark, but for step 1's palettes,
// which draw a line. BrandMark draws the pair by the page's mode, so it is
// given only the one that applies.
const s = messages.themeManager.assistant.sample;

export type SampleMode = "light" | "dark";
export type SampleDevice = "computer" | "phone";

/** What the pictures show of the company. */
export interface SampleCompany extends BarBrand {
  loginBackground: string | null;
  glassPhoto: string | null;
}

/** Each picture's own size, in rem: the screen is drawn at it and then shrunk to its box. */
const CARD = { width: 20, height: 16 };
const PALETTE = { width: 16, height: 7 };
const SCREENS: Record<SampleDevice, { width: number; height: number }> = { computer: { width: 44, height: 28 }, phone: { width: 22, height: 36 } };

/** A screen shrunk to the width it is given, as a photo of it would be: it never makes the page scroll sideways. */
function Picture({ size, style, children }: { size: { width: number; height: number }; style: CSSProperties; children: ReactNode }) {
  return (
    <div inert aria-hidden="true" className="@container overflow-hidden rounded-lg border border-line" style={{ aspectRatio: `${size.width} / ${size.height}` }}>
      <div
        className="relative isolate flex origin-top-left flex-col overflow-hidden bg-canvas font-sans text-fg"
        style={{ ...style, width: `${size.width}rem`, height: `${size.height}rem`, transform: `scale(tan(atan2(100cqi, ${size.width}rem)))` }}
      >
        {children}
      </div>
    </div>
  );
}

/** The logo for this ground, or the other one when it is missing. */
const logoFor = (company: SampleCompany, ground: SampleMode) => (ground === "dark" ? (company.dark ?? company.light) : (company.light ?? company.dark));

/** `wordless`: without a logo, a line in place of Scalia's name. */
function Bar({ company, header, wordless = false, children }: { company: SampleCompany; header: string; wordless?: boolean; children?: ReactNode }) {
  const logo = logoFor(company, barLogoVariant(header));
  return (
    <div className="flex h-(--app-header-height) shrink-0 items-center gap-3 border-b border-line bg-header px-4 text-on-header">
      {wordless && !logo ? <div className="h-2.5 w-24 rounded-full bg-on-header" /> : <BarMark brand={logo && { name: company.name, light: logo, dark: null }} />}
      {children}
    </div>
  );
}

/** What lies under the bar, on Glass's layer when the style is Glass (globals.css, [data-glass-preview]), as the editor's preview draws it. */
function Ground({ glass, className, children }: { glass: { photo: string | null; variant: GlassVariant } | null; className: string; children: ReactNode }) {
  return (
    <div data-glass-preview={glass ? "" : undefined} data-glass-preview-variant={glass?.variant} className={`relative min-h-0 flex-1 ${className}`}>
      {glass && <GlassPreviewBackdrop {...glass} />}
      {children}
    </div>
  );
}

/** A card of the app: glass in «Tarjetas» and «Intenso», solid in every other look. */
function Tile({ pane, className, children }: { pane: boolean; className: string; children: ReactNode }) {
  return (
    <div data-glass-preview-card={pane ? "" : undefined} className={`rounded-xl border border-line bg-surface ${className}`}>
      {children}
    </div>
  );
}

const HEADING = "font-bold [font-family:var(--theme-font-heading)]";
const PRIMARY = "inline-flex w-fit items-center justify-center rounded-lg bg-accent px-4 py-2 text-sm font-semibold text-on-accent";

function Figure({ label, value, pane }: { label: string; value: number; pane: boolean }) {
  return (
    <Tile pane={pane} className="p-3">
      <p className="truncate text-xs text-fg-subtle">{label}</p>
      <p className="mt-1 text-2xl font-bold">{value}</p>
    </Tile>
  );
}

/** Text the picture only hints at. */
const Line = ({ className }: { className: string }) => <div className={`h-2 rounded-full bg-line ${className}`} />;

/** Whether the look is Glass, and whether its cards are panes. */
function glassOf(preset: ThemePreset, variant: GlassVariant, company: SampleCompany) {
  const glass = preset.id === "glass" ? { photo: company.glassPhoto, variant } : null;
  return { glass, pane: glass !== null && variant !== "panel" };
}

/** Step 1 (PR 7g-4): the bar with the company's logo and the main button, in light mode, as a palette's card. Without a word of its own. */
export function PaletteSample({ preset, company }: { preset: ThemePreset; company: SampleCompany }) {
  return (
    <Picture size={PALETTE} style={sampleStyle(preset, "light")}>
      <Bar company={company} header={paintedColors(preset, "light").header} wordless />
      <div className="flex flex-1 items-center gap-3 px-4">
        <div className="h-7 w-20 shrink-0 rounded-lg bg-accent" />
        <Line className="w-full" />
      </div>
    </Picture>
  );
}

/** Step 2: a style in light mode, as its card. */
export function StyleSample({ preset, variant, company }: { preset: ThemePreset; variant: GlassVariant; company: SampleCompany }) {
  const { glass, pane } = glassOf(preset, variant, company);
  return (
    <Picture size={CARD} style={sampleStyle(preset, "light")}>
      <Bar company={company} header={paintedColors(preset, "light").header} />
      <Ground glass={glass} className="">
        <div className="relative space-y-3 p-4">
          <p className={`truncate text-lg ${HEADING}`}>{company.name}</p>
          <div className="grid grid-cols-2 gap-3">
            <Figure label={s.people} value={128} pane={pane} />
            {/* PR 7g-4: in lines, since every word on screen is counted (the timed test of e2e/theme-wizard.spec.ts). */}
            <Tile pane={pane} className="space-y-3 p-3">
              <Line className="w-3/4" />
              <Line className="w-1/2" />
            </Tile>
          </div>
          <span className={PRIMARY}>{s.open}</span>
        </div>
      </Ground>
    </Picture>
  );
}

/** Step 3: the home or a form inside the app's own bar and navigation. */
export function AppSample({
  screen,
  preset,
  variant,
  company,
  mode,
  device,
}: {
  screen: "home" | "form";
  preset: ThemePreset;
  variant: GlassVariant;
  company: SampleCompany;
  mode: SampleMode;
  device: SampleDevice;
}) {
  const { glass, pane } = glassOf(preset, variant, company);
  const phone = device === "phone";
  return (
    <Picture size={SCREENS[device]} style={sampleStyle(preset, mode)}>
      <Bar company={company} header={paintedColors(preset, mode).header}>
        {!phone && <span className="ml-auto rounded-md border border-header-control px-3 py-1 text-xs">⌘K</span>}
      </Bar>
      <Ground glass={glass} className="flex">
        {!phone && (
          <div data-glass-preview-card={pane ? "" : undefined} className={`relative w-36 shrink-0 space-y-4 border-r border-line p-5 ${glass ? "" : "bg-surface"}`}>
            <Line className="w-full bg-accent" />
            <Line className="w-3/4" />
            <Line className="w-full" />
            <Line className="w-2/3" />
          </div>
        )}
        <div className={`relative min-w-0 flex-1 space-y-4 ${phone ? "p-5" : "p-6"}`}>{screen === "home" ? <Home phone={phone} pane={pane} /> : <Form phone={phone} pane={pane} />}</div>
      </Ground>
      {phone && (
        <div className="flex h-12 shrink-0 items-center justify-around border-t border-line bg-surface">
          {[0, 1, 2, 3].map((item) => (
            <span key={item} className={`h-5 w-5 rounded-md ${item === 0 ? "bg-accent" : "bg-line"}`} />
          ))}
        </div>
      )}
    </Picture>
  );
}

function Home({ phone, pane }: { phone: boolean; pane: boolean }) {
  return (
    <>
      <p className={`text-2xl ${HEADING}`}>{s.home}</p>
      <div className={`grid gap-3 ${phone ? "grid-cols-2" : "grid-cols-3"}`}>
        <Figure label={s.people} value={128} pane={pane} />
        <Figure label={s.pending} value={6} pane={pane} />
        {!phone && <Figure label={s.openings} value={3} pane={pane} />}
      </div>
      <Tile pane={pane} className="space-y-4 p-5">
        <p className={`text-base ${HEADING}`}>{s.requests}</p>
        <Line className="w-3/4" />
        <Line className="w-1/2" />
        <span className={PRIMARY}>{s.newRequest}</span>
      </Tile>
    </>
  );
}

function Form({ phone, pane }: { phone: boolean; pane: boolean }) {
  return (
    <>
      <p className={`text-2xl ${HEADING}`}>{s.form}</p>
      <Tile pane={pane} className="space-y-4 p-5">
        <div className={`grid gap-4 ${phone ? "" : "grid-cols-2"}`}>
          {(["position", "department"] as const).map((field) => (
            <Field key={field} label={s.fields[field]} value={s.values[field]} />
          ))}
        </div>
        <div className="flex gap-3">
          <span className={PRIMARY}>{s.save}</span>
          <span className="inline-flex items-center rounded-lg border border-control bg-surface px-4 py-2 text-sm font-semibold">{s.cancel}</span>
        </div>
      </Tile>
    </>
  );
}

function Field({ label, value = "" }: { label: string; value?: string }) {
  return (
    <div>
      <p className="mb-1 text-sm font-medium text-fg-muted">{label}</p>
      <p className="h-10 rounded-lg border border-control bg-surface-raised px-3 py-2 text-sm">{value}</p>
    </div>
  );
}

/** Step 3: the login. `company` null: Scalia's, as it is without the opt-in. */
export function LoginSample({ preset, company, mode, device }: { preset: ThemePreset; company: SampleCompany | null; mode: SampleMode; device: SampleDevice }) {
  const login = messages.login;
  const logo = company && logoFor(company, mode);
  return (
    <Picture size={SCREENS[device]} style={sampleStyle(preset, mode)}>
      <LoginBackground brand={company && { background: company.loginBackground }} />
      <div className="m-auto w-80 max-w-full space-y-4 p-4">
        <div className={`text-center ${company?.loginBackground ? "rounded-2xl bg-surface px-4 py-2" : ""}`}>
          <LoginMark as="p" className="text-2xl font-bold" brand={company && logo && { tenantName: company.name, logoLight: logo.src, logoDark: null }} />
          <p className="mt-1 text-xs text-fg-muted">{messages.app.tagline}</p>
        </div>
        <div className="space-y-3 rounded-2xl border border-line bg-surface p-5 shadow-xl">
          <p className={`text-base ${HEADING}`}>{login.heading}</p>
          <Field label={login.identifier} />
          <Field label={login.password} />
          <span className={`${PRIMARY} w-full`}>{login.submit}</span>
        </div>
        <p className="rounded-xl border border-line bg-surface px-4 py-2 text-xs font-semibold">{login.privacyNotice}</p>
      </div>
    </Picture>
  );
}
