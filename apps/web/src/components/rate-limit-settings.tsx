"use client";

import { useState } from "react";
import { updateTenantRateLimit } from "@/app/(protected)/admin-center/actions";

export interface RateLimitSetting {
  action: "write" | "api" | "import";
  label: string;
  maxTokens: number;
  windowSeconds: number;
  isDefault: boolean;
}

/** D28: write and API limits of the tenant; login and MFA limits are fixed by the platform. */
export default function RateLimitSettings({ settings }: { settings: RateLimitSetting[] }) {
  return (
    <div className="space-y-3">
      {settings.map((s) => (
        <RateLimitRow key={s.action} setting={s} />
      ))}
      <p className="text-xs text-fg-subtle">
        Los límites de inicio de sesión, MFA y alta de empresa los fija la plataforma.
      </p>
    </div>
  );
}

function RateLimitRow({ setting }: { setting: RateLimitSetting }) {
  const [maxTokens, setMaxTokens] = useState(String(setting.maxTokens));
  const [windowSeconds, setWindowSeconds] = useState(String(setting.windowSeconds));
  const [status, setStatus] = useState<{ error?: string; saved?: boolean }>({});
  const [saving, setSaving] = useState(false);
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
      error: "No se pudo guardar el límite.",
    }));
    setStatus(result.error ? { error: result.error } : { saved: true });
    if (!result.error) setIsDefault(false);
    setSaving(false);
  }

  const input =
    "w-20 rounded-lg border border-control bg-surface-raised px-2 py-1 text-sm text-fg focus:border-focus focus:outline-none";

  return (
    <form onSubmit={save} className="rounded-lg bg-surface-muted px-4 py-3">
      <div className="flex flex-wrap items-center gap-2 text-sm text-fg-muted">
        <span className="mr-auto font-medium">
          {setting.label}
          {isDefault && <span className="ml-2 text-xs text-fg-subtle">(predeterminado)</span>}
        </span>
        <label className="flex items-center gap-1">
          <input
            type="number"
            min={1}
            max={600}
            required
            value={maxTokens}
            onChange={(e) => setMaxTokens(e.target.value)}
            className={input}
            aria-label={`${setting.label}: solicitudes`}
          />
          solicitudes cada
        </label>
        <label className="flex items-center gap-1">
          <input
            type="number"
            min={10}
            max={3600}
            required
            value={windowSeconds}
            onChange={(e) => setWindowSeconds(e.target.value)}
            className={input}
            aria-label={`${setting.label}: segundos`}
          />
          s
        </label>
        <button
          type="submit"
          disabled={saving}
          className="rounded-lg bg-accent px-3 py-1 text-sm font-medium text-on-accent transition hover:bg-accent-hover disabled:opacity-50"
        >
          {saving ? "Guardando..." : "Guardar"}
        </button>
      </div>
      {status.error && <p className="mt-2 text-xs text-danger-fg">{status.error}</p>}
      {status.saved && <p className="mt-2 text-xs text-success-fg">Guardado.</p>}
    </form>
  );
}
