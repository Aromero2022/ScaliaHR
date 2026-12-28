"use client";

import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import { Button } from "@/components/ui/button";
import { messages } from "@/lib/i18n/es-MX";
import { fullReload } from "@/lib/navigation/full-reload";
import { DEFAULT_DISPLAY_PREFERENCES, type DisplayPreferences } from "@/lib/preferences/display";

// D18, D40 (PR 7h-1): «Apariencia», one group of options per preference.
// Saving loads the page in full (fullReload), because the choice lives on
// <html>, which the server renders; the notice is said after that load. The
// form always sends every value, so a transparency that this page does not
// show (another preset than Glass) stays as it was stored.
const t = messages.appearance;
const RADIO = "h-4 w-4 shrink-0 border-control bg-surface-raised text-accent-fg focus:ring-focus";

type Field = keyof DisplayPreferences;

export function DisplayPreferencesForm({
  initial,
  showTransparency,
  save,
}: {
  initial: DisplayPreferences;
  showTransparency: boolean;
  save: (preferences: DisplayPreferences) => Promise<{ error?: string }>;
}) {
  const [values, setValues] = useState(initial);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState<"save" | "reset" | null>(null);
  const saveButton = useRef<HTMLButtonElement>(null);
  const resetButton = useRef<HTMLButtonElement>(null);
  const lastSaving = useRef<"save" | "reset" | null>(null);

  // A button is disabled while saving, which takes the focus away from it: after an error, give it back, unless the
  // person has it somewhere else.
  useEffect(() => {
    const button = (lastSaving.current === "save" ? saveButton : resetButton).current;
    if (saving === null && lastSaving.current !== null && document.activeElement === document.body) button?.focus();
    lastSaving.current = saving;
  }, [saving]);

  async function submit(kind: "save" | "reset") {
    if (saving) return;
    setError(null);
    setSaving(kind);
    const result = await save(kind === "save" ? values : DEFAULT_DISPLAY_PREFERENCES).catch(() => ({ error: t.saveError }));
    if (result.error) {
      setError(result.error);
      setSaving(null);
      return;
    }
    fullReload(kind === "save" ? t.saved : t.resetDone);
  }

  const group = <F extends Field>(field: F, options: Record<DisplayPreferences[F], string>) => (
    <PreferenceGroup
      legend={t.fields[field].legend}
      hint={t.fields[field].hint}
      options={options}
      value={values[field]}
      // While saving, the options stay as they were sent: the load that follows would drop a later choice.
      onPick={(value) => saving === null && setValues((all) => ({ ...all, [field]: value }))}
    />
  );

  return (
    // autoComplete: Firefox would put the options left before the load back over what the server sends.
    <form
      autoComplete="off"
      onSubmit={(event: FormEvent) => {
        event.preventDefault();
        void submit("save");
      }}
      className="space-y-4"
    >
      {group("theme", t.fields.theme.options)}
      {group("contrast", t.fields.contrast.options)}
      {group("fontSize", t.fields.fontSize.options)}
      {group("density", t.fields.density.options)}
      {group("motion", t.fields.motion.options)}
      {showTransparency && group("transparency", t.fields.transparency.options)}
      <div data-glass-strip className="space-y-4">
        <p className="text-sm text-fg-muted">{t.deviceNote}</p>
        {error && (
          <p role="alert" className="text-sm text-danger-fg">
            {error}
          </p>
        )}
        <div className="flex flex-wrap gap-3">
          <Button ref={saveButton} type="submit" loading={saving === "save"} disabled={saving !== null}>
            {t.save}
          </Button>
          <Button ref={resetButton} variant="secondary" loading={saving === "reset"} disabled={saving !== null} onClick={() => void submit("reset")}>
            {t.reset}
          </Button>
        </div>
      </div>
    </form>
  );
}

function PreferenceGroup<V extends string>({
  legend,
  hint,
  options,
  value,
  onPick,
}: {
  legend: string;
  hint: string;
  options: Record<V, string>;
  value: V;
  onPick: (value: V) => void;
}) {
  const id = useId();
  return (
    <div data-glass-card className="rounded-xl border border-line bg-surface p-4 sm:p-card">
      <fieldset aria-describedby={`${id}-hint`}>
        <legend>
          <h2 className="text-base font-semibold text-fg">{legend}</h2>
        </legend>
        <p id={`${id}-hint`} className="mt-1 mb-2 text-sm text-fg-muted">
          {hint}
        </p>
        {(Object.entries(options) as [V, string][]).map(([option, label]) => (
          <label key={option} className="flex min-h-11 items-center gap-3 text-sm text-fg">
            <input type="radio" name={id} value={option} checked={value === option} onChange={() => onPick(option)} className={RADIO} />
            <span>{label}</span>
          </label>
        ))}
      </fieldset>
    </div>
  );
}
