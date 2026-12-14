"use client";

import { useId, useState, type FormEvent } from "react";
import {
  readLoginPolicyCountAction,
  requestPasswordChangeAllAction,
  updateLoginPolicyAction,
} from "@/app/(protected)/admin-center/login-policy/actions";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { InputField } from "@/components/ui/field";
import {
  LOGIN_POLICY_MAX_AGE_DAYS,
  LOGIN_POLICY_MIN_LENGTH,
  type LoginPolicySettings,
  type MfaRequiredFor,
} from "@/lib/auth/login-policy-values";
import { messages } from "@/lib/i18n/es-MX";
import { fullReload } from "@/lib/navigation/full-reload";

// D68 (Phase 11 PR 6b-3): «Contraseña e inicio de sesión». The browser checks
// only that each number is a whole number within its bounds, to say so in
// place; zod and the database's CHECKs decide (the action). Two confirmations
// read their count when they open, never before: MFA for everyone (how many
// active accounts have no factor) and «Pedir a todos cambiar de contraseña»
// (how many it reaches). A write that changed something loads the page in full
// with its notice (fullReload, D70), so the screen shows what the database
// stored; one that changed nothing is said in place.
const t = messages.loginPolicy;

const CARD = "space-y-5 rounded-xl border border-line bg-surface p-6";
const CHECK = "h-4 w-4 shrink-0 rounded-sm border-control bg-surface-raised text-accent-fg focus:ring-focus";
const RADIO = "h-4 w-4 shrink-0 border-control bg-surface-raised text-accent-fg focus:ring-focus";

/** A whole number within [min, max] from a field's text, or null. */
function wholeIn(text: string, { min, max }: { min: number; max: number }): number | null {
  if (!/^\d{1,3}$/.test(text.trim())) return null;
  const value = Number(text.trim());
  return value >= min && value <= max ? value : null;
}

interface LoginPolicyFormProps {
  settings: LoginPolicySettings;
  canEdit: boolean;
}

export function LoginPolicyForm({ settings, canEdit }: LoginPolicyFormProps) {
  if (!canEdit) return <ReadOnly settings={settings} />;
  return (
    <>
      <EditForm settings={settings} />
      <RequestAll />
    </>
  );
}

function ReadOnly({ settings }: { settings: LoginPolicySettings }) {
  return (
    <div className={CARD}>
      <h2 className="text-base font-semibold text-fg">{t.password.heading}</h2>
      <p className="text-sm text-fg-muted">{t.password.floor}</p>
      <dl className="space-y-4 text-sm">
        <div>
          <dt className="font-medium text-fg-muted">{t.password.minLength}</dt>
          <dd className="mt-1 text-fg">{settings.minLength}</dd>
        </div>
        <div>
          <dt className="font-medium text-fg-muted">{t.password.requireSymbol}</dt>
          <dd className="mt-1 text-fg">{settings.requireSymbol ? t.password.symbolYes : t.password.symbolNo}</dd>
        </div>
        <div>
          <dt className="font-medium text-fg-muted">{t.password.maxAgeDays}</dt>
          <dd className="mt-1 text-fg">{settings.maxAgeDays === null ? t.password.never : t.password.days(settings.maxAgeDays)}</dd>
        </div>
        <div>
          <dt className="font-medium text-fg-muted">{t.mfa.legend}</dt>
          <dd className="mt-1 text-fg">{t.mfa[settings.mfaRequiredFor]}</dd>
        </div>
      </dl>
      <p className="text-sm text-fg-muted">{t.password.apiLimit}</p>
    </div>
  );
}

/** A count read when a confirmation opens. */
type Count = { state: "loading" } | { state: "ready"; count: number } | { state: "error"; error: string };

function EditForm({ settings }: { settings: LoginPolicySettings }) {
  const mfaName = useId();
  const [minLength, setMinLength] = useState(String(settings.minLength));
  const [requireSymbol, setRequireSymbol] = useState(settings.requireSymbol);
  const [expires, setExpires] = useState(settings.maxAgeDays !== null);
  const [maxAgeDays, setMaxAgeDays] = useState(String(settings.maxAgeDays ?? 90));
  const [mfaRequiredFor, setMfaRequiredFor] = useState<MfaRequiredFor>(settings.mfaRequiredFor);
  const [fieldErrors, setFieldErrors] = useState<{
    minLength?: string;
    maxAgeDays?: string;
  }>({});
  const [saving, setSaving] = useState(false);
  const [status, setStatus] = useState<{ error?: string; message?: string }>({});
  // The MFA confirmation: open with its count while it is read, null when closed.
  const [mfaCount, setMfaCount] = useState<Count | null>(null);

  /** The four settings as the action takes them, or null after saying in place which field is wrong. */
  function input(): LoginPolicySettings | null {
    const length = wholeIn(minLength, LOGIN_POLICY_MIN_LENGTH);
    const days = expires ? wholeIn(maxAgeDays, LOGIN_POLICY_MAX_AGE_DAYS) : null;
    const errors = {
      ...(length === null ? { minLength: t.errors.invalidMinLength } : {}),
      ...(expires && days === null ? { maxAgeDays: t.errors.invalidMaxAge } : {}),
    };
    setFieldErrors(errors);
    if (length === null || (expires && days === null)) return null;
    return {
      minLength: length,
      requireSymbol,
      maxAgeDays: days,
      mfaRequiredFor,
    };
  }

  async function save(values: LoginPolicySettings) {
    setSaving(true);
    setStatus({});
    const result = await updateLoginPolicyAction(values).catch(() => ({
      success: false as const,
      error: t.errors.saveError,
    }));
    if (!result.success) {
      setStatus({ error: result.error });
      setSaving(false);
      return false;
    }
    if (result.data.changed) {
      fullReload(result.data.message);
      return true;
    }
    setStatus({ message: result.data.message });
    setSaving(false);
    return true;
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const values = input();
    if (!values) return;
    // Turning MFA on for everyone asks first, with the count of accounts that have no factor.
    if (settings.mfaRequiredFor === "admins" && values.mfaRequiredFor === "everyone") {
      setMfaCount({ state: "loading" });
      const read = await readLoginPolicyCountAction({
        count: "accounts_without_mfa",
      }).catch(() => ({
        success: false as const,
        error: t.errors.countError,
      }));
      setMfaCount(read.success ? { state: "ready", count: read.data.count } : { state: "error", error: read.error });
      return;
    }
    await save(values);
  }

  async function confirmMfa() {
    const values = input();
    if (!values) return;
    const saved = await save(values);
    // A refused save closes the confirmation so the form shows its error; a saved one reloads the page.
    if (!saved) setMfaCount(null);
  }

  return (
    <>
      <form onSubmit={submit} className="space-y-6" noValidate>
        <section aria-labelledby={`${mfaName}-password`} className={CARD}>
          <h2 id={`${mfaName}-password`} className="text-base font-semibold text-fg">
            {t.password.heading}
          </h2>
          <p className="text-sm text-fg-muted">{t.password.floor}</p>
          <InputField
            label={t.password.minLength}
            hint={t.password.minLengthHint}
            error={fieldErrors.minLength}
            inputMode="numeric"
            value={minLength}
            onChange={(e) => setMinLength(e.target.value)}
            autoComplete="off"
            className="min-h-11 max-w-40"
          />
          <label className="flex min-h-11 items-center gap-3 text-sm text-fg">
            <input type="checkbox" checked={requireSymbol} onChange={(e) => setRequireSymbol(e.target.checked)} className={CHECK} />
            <span>{t.password.requireSymbol}</span>
          </label>
          <div className="space-y-3">
            <label className="flex min-h-11 items-center gap-3 text-sm text-fg">
              <input
                type="checkbox"
                checked={expires}
                onChange={(e) => setExpires(e.target.checked)}
                aria-describedby={`${mfaName}-expires-hint`}
                className={CHECK}
              />
              <span>{t.password.expires}</span>
            </label>
            <p id={`${mfaName}-expires-hint`} className="text-xs text-fg-subtle">
              {t.password.expiresHint}
            </p>
            {expires && (
              <InputField
                label={t.password.maxAgeDays}
                hint={t.password.maxAgeDaysHint}
                error={fieldErrors.maxAgeDays}
                inputMode="numeric"
                value={maxAgeDays}
                onChange={(e) => setMaxAgeDays(e.target.value)}
                autoComplete="off"
                className="min-h-11 max-w-40"
              />
            )}
          </div>
          <p className="rounded-lg bg-surface-muted px-4 py-3 text-sm text-fg-muted">{t.password.apiLimit}</p>
        </section>

        <section aria-labelledby={`${mfaName}-mfa`} className={CARD}>
          <h2 id={`${mfaName}-mfa`} className="text-base font-semibold text-fg">
            {t.mfa.heading}
          </h2>
          <fieldset aria-describedby={`${mfaName}-mfa-hint`}>
            <legend className="mb-1 text-sm font-medium text-fg-muted">{t.mfa.legend}</legend>
            {(["admins", "everyone"] as const).map((value) => (
              <label key={value} className="flex min-h-11 items-center gap-3 text-sm text-fg">
                <input
                  type="radio"
                  name={mfaName}
                  value={value}
                  checked={mfaRequiredFor === value}
                  onChange={() => setMfaRequiredFor(value)}
                  className={RADIO}
                />
                <span>{t.mfa[value]}</span>
              </label>
            ))}
            <p id={`${mfaName}-mfa-hint`} className="mt-1 text-xs text-fg-subtle">
              {t.mfa.hint}
            </p>
          </fieldset>
        </section>

        <div className="space-y-2">
          <Button type="submit" loading={saving && mfaCount === null}>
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

      <Dialog open={mfaCount !== null} onClose={() => setMfaCount(null)} title={t.mfa.confirmTitle} busy={saving}>
        {mfaCount && (
          <div className="space-y-5">
            <p role="status" className="text-sm text-fg">
              {mfaCount.state === "loading" ? t.mfa.loading : mfaCount.state === "ready" ? t.mfa.withoutFactor(mfaCount.count) : ""}
            </p>
            {mfaCount.state === "ready" && <p className="text-sm text-fg-muted">{t.mfa.withFactor}</p>}
            {mfaCount.state === "error" && (
              <p role="alert" className="text-sm text-danger-fg">
                {mfaCount.error}
              </p>
            )}
            <div className="flex flex-wrap gap-3 pt-1">
              <Button className="flex-1" onClick={confirmMfa} loading={saving} disabled={mfaCount.state !== "ready"}>
                {t.mfa.confirm}
              </Button>
              <Button variant="secondary" onClick={() => setMfaCount(null)} disabled={saving}>
                {t.cancel}
              </Button>
            </div>
          </div>
        )}
      </Dialog>
    </>
  );
}

function RequestAll() {
  const headingId = useId();
  const [reach, setReach] = useState<Count | null>(null);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function open() {
    setError(null);
    setReach({ state: "loading" });
    const read = await readLoginPolicyCountAction({
      count: "password_change_reach",
    }).catch(() => ({
      success: false as const,
      error: t.errors.countError,
    }));
    setReach(read.success ? { state: "ready", count: read.data.count } : { state: "error", error: read.error });
  }

  async function confirm() {
    setSending(true);
    setError(null);
    const result = await requestPasswordChangeAllAction({
      confirmed: true,
    }).catch(() => ({
      success: false as const,
      error: t.errors.requestError,
    }));
    if (result.success) {
      fullReload(result.data.message);
      return;
    }
    setError(result.error);
    setSending(false);
  }

  return (
    <section aria-labelledby={headingId} className={CARD}>
      <h2 id={headingId} className="text-base font-semibold text-fg">
        {t.requestAll.heading}
      </h2>
      <p className="text-sm text-fg-muted">{t.requestAll.description}</p>
      <Button variant="secondary" onClick={open}>
        {t.requestAll.open}
      </Button>
      <Dialog open={reach !== null} onClose={() => setReach(null)} title={t.requestAll.confirmTitle} busy={sending}>
        {reach && (
          <div className="space-y-5">
            <p role="status" className="text-sm text-fg">
              {reach.state === "loading" ? t.requestAll.loading : reach.state === "ready" ? t.requestAll.reach(reach.count) : ""}
            </p>
            {reach.state === "error" && (
              <p role="alert" className="text-sm text-danger-fg">
                {reach.error}
              </p>
            )}
            {error && (
              <p role="alert" className="text-sm text-danger-fg">
                {error}
              </p>
            )}
            <div className="flex flex-wrap gap-3 pt-1">
              <Button className="flex-1" onClick={confirm} loading={sending} disabled={reach.state !== "ready" || reach.count === 0}>
                {t.requestAll.confirm}
              </Button>
              <Button variant="secondary" onClick={() => setReach(null)} disabled={sending}>
                {t.cancel}
              </Button>
            </div>
          </div>
        )}
      </Dialog>
    </section>
  );
}
