"use client";

import { useId, useState } from "react";
import { updateTenantRateLimit } from "@/app/(protected)/admin-center/actions";
import { Button } from "@/components/ui/button";
import { InputField } from "@/components/ui/field";
import { messages } from "@/lib/i18n/es-MX";

const t = messages.adminCenter.rateLimitForm;

export interface RateLimitSetting {
  action: "write" | "api" | "import";
  label: string;
  maxTokens: number;
  windowSeconds: number;
  isDefault: boolean;
}

/**
 * D28: write and API limits of the tenant; login and MFA limits are fixed by the platform.
 * D68 (PR 6a, item 3): each limit is a group with its legend, two Fields (labels always visible, 44 px) and one
 * Button (D43); what it saves and how it says so did not change.
 */
export default function RateLimitSettings({ settings }: { settings: RateLimitSetting[] }) {
  return (
    <div className="space-y-3">
      {settings.map((s) => (
        <RateLimitRow key={s.action} setting={s} />
      ))}
      <p className="text-xs text-fg-subtle">{t.platformNote}</p>
    </div>
  );
}

function RateLimitRow({ setting }: { setting: RateLimitSetting }) {
  const [maxTokens, setMaxTokens] = useState(String(setting.maxTokens));
  const [windowSeconds, setWindowSeconds] = useState(String(setting.windowSeconds));
  const [status, setStatus] = useState<{ error?: string; saved?: boolean }>({});
  const [saving, setSaving] = useState(false);
  const errorId = useId();
  // PR 7: the action renders the page again no more (D59), so a saved limit is the tenant's own from here on;
  // a new payload from the server says again what it is.
  const [isDefault, setIsDefault] = useState(setting.isDefault);
  const [serverDefault, setServerDefault] = useState(setting.isDefault);
  if (setting.isDefault !== serverDefault) {
    setServerDefault(setting.isDefault);
    setIsDefault(setting.isDefault);
  }

  async function save(e: React.FormEvent) {
    e.preventDefault();
    setSaving(true);
    const result = await updateTenantRateLimit({ action: setting.action, maxTokens, windowSeconds }).catch(() => ({
      error: t.saveError,
    }));
    setStatus(result.error ? { error: result.error } : { saved: true });
    if (!result.error) setIsDefault(false);
    setSaving(false);
  }

  return (
    <form onSubmit={save} className="rounded-lg bg-surface-muted px-4 py-3">
      <fieldset aria-describedby={status.error ? errorId : undefined}>
        <legend className="text-sm font-medium text-fg-muted">
          {setting.label}
          {isDefault && <span className="ml-2 text-xs text-fg-subtle">{t.isDefault}</span>}
        </legend>
        <div className="mt-3 flex flex-wrap items-start gap-4">
          <div className="w-40">
            <InputField
              type="number"
              min={1}
              max={600}
              required
              label={t.requests}
              hint={t.requestsHint}
              value={maxTokens}
              onChange={(e) => setMaxTokens(e.target.value)}
              className="min-h-11"
            />
          </div>
          <div className="w-48">
            <InputField
              type="number"
              min={10}
              max={3600}
              required
              label={t.seconds}
              hint={t.secondsHint}
              value={windowSeconds}
              onChange={(e) => setWindowSeconds(e.target.value)}
              className="min-h-11"
            />
          </div>
          <Button type="submit" loading={saving} className="mt-7">
            {t.save}
          </Button>
        </div>
      </fieldset>
      {status.error && (
        <p id={errorId} role="alert" className="mt-2 text-xs text-danger-fg">
          {status.error}
        </p>
      )}
      <p role="status" className="mt-2 text-xs text-success-fg">
        {status.saved && !status.error ? t.saved : ""}
      </p>
    </form>
  );
}
