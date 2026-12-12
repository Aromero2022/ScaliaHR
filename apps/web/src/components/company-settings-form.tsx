"use client";

import { useState, type FormEvent, type KeyboardEvent } from "react";
import { updateCompanySettingsAction } from "@/app/(protected)/admin-center/company-settings/actions";
import { useSettledAnnouncement } from "@/components/person-search";
import { Button } from "@/components/ui/button";
import { InputField, SelectField } from "@/components/ui/field";
import { messages } from "@/lib/i18n/es-MX";
import { fullReload } from "@/lib/navigation/full-reload";
import { COMPANY_LOCALES, type CompanyLocale } from "@/lib/tenant/company-locales";
import type { CompanySettings } from "@/lib/tenant/company-settings";

// D68 (Phase 11, PR 6a): «Configuración de la empresa». The zone list comes
// from the server (companyTimeZones()); the browser formats no date (D42). A
// filter narrows the long list of zones and the select keeps the chosen zone
// whatever the filter says, so the value saved is always the one shown. A
// saved zone loads the page in full (fullReload): the action revalidated the
// tenant's cached zone, which renders the page again in its response (D59,
// PR 7), and every date on the next page is in the new zone. A saved language
// alone changes nothing on screen and is said in place.
const t = messages.companySettings;

/** "America/Mexico_City" → "america/mexico city", for a filter that ignores case, accents and underscores. */
function searchable(text: string): string {
  return text
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replaceAll("_", " ")
    .toLowerCase()
    .trim();
}

/** A zone as the list shows it: the IANA name, with spaces for underscores. */
function zoneLabel(zone: string): string {
  return zone.replaceAll("_", " ");
}

interface CompanySettingsFormProps {
  settings: CompanySettings;
  zones: readonly string[];
  canEdit: boolean;
}

export function CompanySettingsForm({ settings, zones, canEdit }: CompanySettingsFormProps) {
  if (!canEdit) {
    return (
      <dl className="space-y-4 text-sm">
        <div>
          <dt className="font-medium text-fg-muted">{t.timeZone.label}</dt>
          <dd className="mt-1 text-fg">{zoneLabel(settings.timeZone)}</dd>
        </div>
        <div>
          <dt className="font-medium text-fg-muted">{t.locale.label}</dt>
          <dd className="mt-1 text-fg">{t.locale.names[settings.locale]}</dd>
        </div>
      </dl>
    );
  }
  return <EditForm settings={settings} zones={zones} />;
}

function EditForm({ settings, zones }: Omit<CompanySettingsFormProps, "canEdit">) {
  const [filter, setFilter] = useState("");
  const [timeZone, setTimeZone] = useState(settings.timeZone);
  const [locale, setLocale] = useState<CompanyLocale>(settings.locale);
  const [saving, setSaving] = useState(false);
  const [status, setStatus] = useState<{ error?: string; message?: string }>({});

  const query = searchable(filter);
  const matching = query ? zones.filter((zone) => searchable(zone).includes(query)) : zones;
  // The chosen zone stays an option (first) when the filter hides it, or when it is not in the list (stored before D68).
  const kept = !matching.includes(timeZone);
  const options = kept ? [timeZone, ...matching] : matching;
  // The count says the matching zones, and that the chosen one is also listed when it is not one of them.
  const count = !query
    ? ""
    : matching.length === 0
      ? t.timeZone.noMatch
      : kept
        ? `${t.timeZone.matches(matching.length)} ${t.timeZone.keptFirst}`
        : t.timeZone.matches(matching.length);
  // Said once the typing settles, not on every key (as ⌘K and the Admin Center's tool search, 9c PR 6b), and
  // only while it is the count of what is typed now: never a previous query's in the 600 ms after a new key.
  const settled = useSettledAnnouncement(count);
  const announcement = settled === count ? count : "";

  // Enter in the filter only filters: it never submits the form (WCAG 3.2.2). An Enter that ends an IME
  // composition is the IME's.
  function stayInFilter(event: KeyboardEvent<HTMLInputElement>) {
    if (event.key === "Enter" && !event.nativeEvent.isComposing) event.preventDefault();
  }

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setSaving(true);
    setStatus({});
    const result = await updateCompanySettingsAction({ timeZone, locale }).catch(() => ({
      success: false as const,
      error: t.errors.saveError,
    }));
    if (!result.success) {
      setStatus({ error: result.error });
      setSaving(false);
      return;
    }
    if (result.data.timeZoneChanged) {
      fullReload(result.data.message);
      return;
    }
    setStatus({ message: result.data.message });
    setSaving(false);
  }

  return (
    <form onSubmit={save} className="space-y-5">
      <div>
        <InputField
          type="search"
          label={t.timeZone.filterLabel}
          hint={t.timeZone.filterHint}
          value={filter}
          onChange={(e) => setFilter(e.target.value)}
          onKeyDown={stayInFilter}
          autoComplete="off"
          className="min-h-11"
        />
        {/* How many zones the list shows: at once on screen, and said by the status once the typing settles. */}
        <p aria-hidden="true" className="mt-1 text-xs text-fg-muted">
          {count}
        </p>
        <p role="status" className="sr-only">
          {announcement}
        </p>
      </div>
      <SelectField label={t.timeZone.label} hint={t.timeZone.hint} value={timeZone} onChange={(e) => setTimeZone(e.target.value)} className="min-h-11">
        {options.map((zone) => (
          <option key={zone} value={zone}>
            {zoneLabel(zone)}
          </option>
        ))}
      </SelectField>
      <SelectField
        label={t.locale.label}
        hint={t.locale.hint}
        value={locale}
        onChange={(e) => setLocale(e.target.value === "en" ? "en" : "es")}
        className="min-h-11"
      >
        {COMPANY_LOCALES.map((code) => (
          <option key={code} value={code} lang={code === "en" ? "en-US" : "es-MX"}>
            {t.locale.names[code]}
          </option>
        ))}
      </SelectField>
      <div className="space-y-2">
        <Button type="submit" loading={saving}>
          {t.save}
        </Button>
        <p role="status" className="text-sm text-success-fg">
          {status.message ?? ""}
        </p>
        {status.error && (
          <p role="alert" className="text-sm text-danger-fg">
            {status.error}
          </p>
        )}
      </div>
    </form>
  );
}
