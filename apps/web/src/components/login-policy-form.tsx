"use client";

import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import {
  readLoginPolicyCountAction,
  requestPasswordChangeAllAction,
  updateLoginPolicyAction,
} from "@/app/(protected)/admin-center/login-policy/actions";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { InputField } from "@/components/ui/field";
import {
  LOGIN_IDENTIFIERS,
  LOGIN_POLICY_LOCKOUT_THRESHOLD,
  LOGIN_POLICY_MAX_AGE_DAYS,
  LOGIN_POLICY_MIN_LENGTH,
  lockoutStepsValid,
  type LoginIdentifier,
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
// stored; one that changed nothing is said in place. A count that answers
// after its confirmation was closed is dropped. The focus never falls to the
// page: an invalid save goes to the first wrong field, a refused one back to
// the button that tried it, which names the refusal (aria-describedby). What a
// save from the MFA confirmation says is shown once it has closed, never to the
// page its modal keeps inert. What signs in (PR 6c) shows, with the page, how
// many active accounts have no employee number: the action refuses the change to
// «Solo con su número de empleado» if that count is above 0 when it is saved.
// The lockout (PR 6d-1) is a switch, its attempts and its minutes, written as a
// list separated by commas; off, the minutes stay as they were stored.
// «¿Olvidaste tu contraseña?» (PR 6d-2) is a switch, saved and audited with the rest.
const t = messages.loginPolicy;

const CARD = "space-y-5 rounded-xl border border-line bg-surface p-card";
const CHECK = "h-4 w-4 shrink-0 rounded-sm border-control bg-surface-raised text-accent-fg focus:ring-focus";
const RADIO = "h-4 w-4 shrink-0 border-control bg-surface-raised text-accent-fg focus:ring-focus";

/** A whole number within [min, max] from a field's text, or null. */
function wholeIn(text: string, { min, max }: { min: number; max: number }): number | null {
  if (!/^\d{1,3}$/.test(text.trim())) return null;
  const value = Number(text.trim());
  return value >= min && value <= max ? value : null;
}

/** The minutes of each lock from a field's text («1, 5, 15»), or null when they are not 1 to 5 increasing whole numbers of 1 to 60. */
function lockoutSteps(text: string): number[] | null {
  const parts = text.split(",").map((part) => part.trim());
  if (parts.some((part) => !/^\d{1,2}$/.test(part))) return null;
  const steps = parts.map(Number);
  return lockoutStepsValid(steps) ? steps : null;
}

/** The active accounts without an employee number, read with the page for an editor, or why they could not be. */
export type WithoutNumber = { count: number; error?: never } | { count?: never; error: string };

interface LoginPolicyFormProps {
  settings: LoginPolicySettings;
  canEdit: boolean;
  /** Read only for an editor; null for a reader. */
  withoutNumber: WithoutNumber | null;
}

export function LoginPolicyForm({ settings, canEdit, withoutNumber }: LoginPolicyFormProps) {
  if (!canEdit || withoutNumber === null) return <ReadOnly settings={settings} />;
  return (
    <>
      <EditForm settings={settings} withoutNumber={withoutNumber} />
      <RequestAll />
    </>
  );
}

function ReadOnly({ settings }: { settings: LoginPolicySettings }) {
  return (
    <div data-glass-card className={CARD}>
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
        <div>
          <dt className="font-medium text-fg-muted">{t.signIn.legend}</dt>
          <dd className="mt-1 text-fg">{t.signIn[settings.loginIdentifier]}</dd>
        </div>
        <div>
          <dt className="font-medium text-fg-muted">{t.lockout.threshold}</dt>
          <dd className="mt-1 text-fg">{settings.lockoutThreshold === null ? t.lockout.off : t.lockout.attempts(settings.lockoutThreshold)}</dd>
        </div>
        {settings.lockoutThreshold !== null && (
          <div>
            <dt className="font-medium text-fg-muted">{t.lockout.steps}</dt>
            <dd className="mt-1 text-fg">{t.lockout.minutes(settings.lockoutStepsMinutes)}</dd>
          </div>
        )}
        <div>
          <dt className="font-medium text-fg-muted">{t.selfServiceReset.enabled}</dt>
          <dd className="mt-1 text-fg">{settings.selfServiceResetEnabled ? t.selfServiceReset.yes : t.selfServiceReset.no}</dd>
        </div>
      </dl>
      <p className="text-sm text-fg-muted">{t.password.apiLimit}</p>
      <p className="text-sm text-fg-muted">{t.signIn.apiLimit}</p>
      <p className="text-sm text-fg-muted">{t.lockout.account}</p>
      <p className="text-sm text-fg-muted">{t.selfServiceReset.hint}</p>
    </div>
  );
}

/** A count read when a confirmation opens. */
type Count = { state: "loading" } | { state: "ready"; count: number } | { state: "error"; error: string };

/** How a save ended: the page reloads with its notice, nothing changed (said in place), or refused. */
type SaveOutcome = "reloading" | "unchanged" | "failed";

/** What the form says under «Guardar cambios»: a refusal, or that nothing changed. */
type Status = { error?: string; message?: string };

function EditForm({ settings, withoutNumber }: { settings: LoginPolicySettings; withoutNumber: WithoutNumber }) {
  const mfaName = useId();
  const [minLength, setMinLength] = useState(String(settings.minLength));
  const [requireSymbol, setRequireSymbol] = useState(settings.requireSymbol);
  const [expires, setExpires] = useState(settings.maxAgeDays !== null);
  const [maxAgeDays, setMaxAgeDays] = useState(String(settings.maxAgeDays ?? 90));
  const [mfaRequiredFor, setMfaRequiredFor] = useState<MfaRequiredFor>(settings.mfaRequiredFor);
  const [loginIdentifier, setLoginIdentifier] = useState<LoginIdentifier>(settings.loginIdentifier);
  const [lockout, setLockout] = useState(settings.lockoutThreshold !== null);
  const [lockoutThreshold, setLockoutThreshold] = useState(String(settings.lockoutThreshold ?? 5));
  const [lockoutStepsText, setLockoutStepsText] = useState(settings.lockoutStepsMinutes.join(", "));
  const [selfServiceReset, setSelfServiceReset] = useState(settings.selfServiceResetEnabled);
  const [fieldErrors, setFieldErrors] = useState<{
    minLength?: string;
    maxAgeDays?: string;
    lockoutThreshold?: string;
    lockoutSteps?: string;
  }>({});
  const [saving, setSaving] = useState(false);
  const [status, setStatus] = useState<Status>({});
  // What a save from the MFA confirmation said, held until the confirmation has closed: while it is open the
  // rest of the page is inert, and a message put there then might never be read out.
  const [afterClose, setAfterClose] = useState<Status | null>(null);
  // The MFA confirmation: open with its count while it is read, null when closed.
  const [mfaCount, setMfaCount] = useState<Count | null>(null);
  // Which read of the MFA count is current: closing the confirmation moves it on, so a late answer is dropped.
  const mfaRead = useRef(0);
  const formRef = useRef<HTMLFormElement>(null);
  const saveRef = useRef<HTMLButtonElement>(null);
  const [invalidSubmits, setInvalidSubmits] = useState(0);

  // An invalid save: the focus goes to the first field that says what is wrong.
  useEffect(() => {
    if (invalidSubmits > 0) formRef.current?.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus();
  }, [invalidSubmits]);
  // A refused save: the focus goes back to «Guardar cambios», enabled again, next to the alert.
  useEffect(() => {
    if (status.error && !saving && mfaCount === null) saveRef.current?.focus();
  }, [status.error, saving, mfaCount]);
  // The confirmation has closed (the Dialog's own effect ran first): now its save's message goes in.
  useEffect(() => {
    if (afterClose && mfaCount === null) {
      setStatus(afterClose);
      setAfterClose(null);
    }
  }, [afterClose, mfaCount]);

  function closeMfa() {
    mfaRead.current += 1;
    setMfaCount(null);
  }

  /** A field changed: its error and the last save's message no longer apply. */
  function edited(field?: "minLength" | "maxAgeDays" | "lockoutThreshold" | "lockoutSteps") {
    if (field) setFieldErrors((errors) => ({ ...errors, [field]: undefined }));
    setStatus({});
  }

  /** The eight settings as the action takes them, or null after saying in place which field is wrong. */
  function input(): LoginPolicySettings | null {
    const length = wholeIn(minLength, LOGIN_POLICY_MIN_LENGTH);
    const days = expires ? wholeIn(maxAgeDays, LOGIN_POLICY_MAX_AGE_DAYS) : null;
    const threshold = lockout ? wholeIn(lockoutThreshold, LOGIN_POLICY_LOCKOUT_THRESHOLD) : null;
    // Off, the minutes are not shown: what is stored goes back unchanged.
    const steps = lockout ? lockoutSteps(lockoutStepsText) : settings.lockoutStepsMinutes;
    const errors = {
      ...(length === null ? { minLength: t.errors.invalidMinLength } : {}),
      ...(expires && days === null ? { maxAgeDays: t.errors.invalidMaxAge } : {}),
      ...(lockout && threshold === null ? { lockoutThreshold: t.errors.invalidLockoutThreshold } : {}),
      ...(steps === null ? { lockoutSteps: t.errors.invalidLockoutSteps } : {}),
    };
    setFieldErrors(errors);
    if (length === null || (expires && days === null) || (lockout && threshold === null) || steps === null) {
      setInvalidSubmits((n) => n + 1);
      return null;
    }
    return {
      minLength: length,
      requireSymbol,
      maxAgeDays: days,
      mfaRequiredFor,
      loginIdentifier,
      lockoutThreshold: threshold,
      lockoutStepsMinutes: steps,
      selfServiceResetEnabled: selfServiceReset,
    };
  }

  /** Saves, and hands what to say under the button to `say`: at once from the form, after closing from the confirmation. */
  async function save(values: LoginPolicySettings, say: (status: Status) => void): Promise<SaveOutcome> {
    setSaving(true);
    setStatus({});
    const result = await updateLoginPolicyAction(values).catch(() => ({
      success: false as const,
      error: t.errors.saveError,
    }));
    if (!result.success) {
      say({ error: result.error });
      setSaving(false);
      return "failed";
    }
    if (result.data.changed) {
      fullReload(result.data.message);
      return "reloading";
    }
    say({ message: result.data.message });
    setSaving(false);
    return "unchanged";
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const values = input();
    if (!values) return;
    // Turning MFA on for everyone asks first, with the count of accounts that have no factor.
    if (settings.mfaRequiredFor === "admins" && values.mfaRequiredFor === "everyone") {
      const current = (mfaRead.current += 1);
      setMfaCount({ state: "loading" });
      const read = await readLoginPolicyCountAction({
        count: "accounts_without_mfa",
      }).catch(() => ({
        success: false as const,
        error: t.errors.countError,
      }));
      if (current !== mfaRead.current) return;
      setMfaCount(read.success ? { state: "ready", count: read.data.count } : { state: "error", error: read.error });
      return;
    }
    await save(values, setStatus);
  }

  async function confirmMfa() {
    const values = input();
    // Only a save that reloads the page keeps the confirmation open; otherwise the form says what happened.
    if (!values || (await save(values, setAfterClose)) !== "reloading") closeMfa();
  }

  return (
    <>
      <form ref={formRef} onSubmit={submit} className="space-y-section" noValidate>
        <section aria-labelledby={`${mfaName}-password`} data-glass-card className={CARD}>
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
            onChange={(e) => {
              setMinLength(e.target.value);
              edited("minLength");
            }}
            autoComplete="off"
            className="min-h-11 max-w-40"
          />
          <label className="flex min-h-11 items-center gap-3 text-sm text-fg">
            <input
              type="checkbox"
              checked={requireSymbol}
              onChange={(e) => {
                setRequireSymbol(e.target.checked);
                edited();
              }}
              className={CHECK}
            />
            <span>{t.password.requireSymbol}</span>
          </label>
          <div className="space-y-3">
            <label className="flex min-h-11 items-center gap-3 text-sm text-fg">
              <input
                type="checkbox"
                checked={expires}
                onChange={(e) => {
                  setExpires(e.target.checked);
                  edited("maxAgeDays");
                }}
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
                onChange={(e) => {
                  setMaxAgeDays(e.target.value);
                  edited("maxAgeDays");
                }}
                autoComplete="off"
                className="min-h-11 max-w-40"
              />
            )}
          </div>
          <p className="rounded-lg bg-surface-muted px-4 py-3 text-sm text-fg-muted">{t.password.apiLimit}</p>
        </section>

        <section aria-labelledby={`${mfaName}-mfa`} data-glass-card className={CARD}>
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
                  onChange={() => {
                    setMfaRequiredFor(value);
                    edited();
                  }}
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

        <section aria-labelledby={`${mfaName}-sign-in`} data-glass-card className={CARD}>
          <h2 id={`${mfaName}-sign-in`} className="text-base font-semibold text-fg">
            {t.signIn.heading}
          </h2>
          <fieldset aria-describedby={`${mfaName}-sign-in-hint ${mfaName}-sign-in-count`}>
            <legend className="mb-1 text-sm font-medium text-fg-muted">{t.signIn.legend}</legend>
            {LOGIN_IDENTIFIERS.map((value) => (
              <label key={value} className="flex min-h-11 items-center gap-3 text-sm text-fg">
                <input
                  type="radio"
                  name={`${mfaName}-sign-in`}
                  value={value}
                  checked={loginIdentifier === value}
                  onChange={() => {
                    setLoginIdentifier(value);
                    edited();
                  }}
                  className={RADIO}
                />
                <span>{t.signIn[value]}</span>
              </label>
            ))}
            <p id={`${mfaName}-sign-in-hint`} className="mt-1 text-xs text-fg-subtle">
              {t.signIn.hint}
            </p>
            <p id={`${mfaName}-sign-in-count`} className={withoutNumber.error === undefined ? "mt-2 text-sm text-fg-muted" : "mt-2 text-sm text-danger-fg"}>
              {withoutNumber.error ?? t.signIn.withoutNumber(withoutNumber.count)}
            </p>
          </fieldset>
          <p className="rounded-lg bg-surface-muted px-4 py-3 text-sm text-fg-muted">{t.signIn.apiLimit}</p>
        </section>

        <section aria-labelledby={`${mfaName}-lockout`} data-glass-card className={CARD}>
          <h2 id={`${mfaName}-lockout`} className="text-base font-semibold text-fg">
            {t.lockout.heading}
          </h2>
          <div className="space-y-3">
            <label className="flex min-h-11 items-center gap-3 text-sm text-fg">
              <input
                type="checkbox"
                checked={lockout}
                onChange={(e) => {
                  setLockout(e.target.checked);
                  setFieldErrors((errors) => ({ ...errors, lockoutThreshold: undefined, lockoutSteps: undefined }));
                  setStatus({});
                }}
                aria-describedby={`${mfaName}-lockout-hint`}
                className={CHECK}
              />
              <span>{t.lockout.enabled}</span>
            </label>
            <p id={`${mfaName}-lockout-hint`} className="text-xs text-fg-subtle">
              {t.lockout.enabledHint}
            </p>
            {lockout && (
              <>
                <InputField
                  label={t.lockout.threshold}
                  hint={t.lockout.thresholdHint}
                  error={fieldErrors.lockoutThreshold}
                  inputMode="numeric"
                  value={lockoutThreshold}
                  onChange={(e) => {
                    setLockoutThreshold(e.target.value);
                    edited("lockoutThreshold");
                  }}
                  autoComplete="off"
                  className="min-h-11 max-w-40"
                />
                <InputField
                  label={t.lockout.steps}
                  hint={t.lockout.stepsHint}
                  error={fieldErrors.lockoutSteps}
                  value={lockoutStepsText}
                  onChange={(e) => {
                    setLockoutStepsText(e.target.value);
                    edited("lockoutSteps");
                  }}
                  autoComplete="off"
                  className="min-h-11 max-w-60"
                />
              </>
            )}
          </div>
          <p className="rounded-lg bg-surface-muted px-4 py-3 text-sm text-fg-muted">{t.lockout.account}</p>
        </section>

        <section aria-labelledby={`${mfaName}-self-service`} data-glass-card className={CARD}>
          <h2 id={`${mfaName}-self-service`} className="text-base font-semibold text-fg">
            {t.selfServiceReset.heading}
          </h2>
          <div className="space-y-3">
            <label className="flex min-h-11 items-center gap-3 text-sm text-fg">
              <input
                type="checkbox"
                checked={selfServiceReset}
                onChange={(e) => {
                  setSelfServiceReset(e.target.checked);
                  edited();
                }}
                aria-describedby={`${mfaName}-self-service-hint`}
                className={CHECK}
              />
              <span>{t.selfServiceReset.enabled}</span>
            </label>
            <p id={`${mfaName}-self-service-hint`} className="text-xs text-fg-subtle">
              {t.selfServiceReset.hint}
            </p>
          </div>
        </section>

        <div data-glass-strip className="space-y-2">
          <Button
            ref={saveRef}
            type="submit"
            loading={saving && mfaCount === null}
            aria-describedby={status.error ? `${mfaName}-error` : status.message ? `${mfaName}-status` : undefined}
          >
            {t.save}
          </Button>
          <p id={`${mfaName}-status`} role="status" className="text-sm text-success-fg">
            {status.message ?? ""}
          </p>
          {status.error && (
            <p id={`${mfaName}-error`} role="alert" className="text-sm text-danger-fg">
              {status.error}
            </p>
          )}
        </div>
      </form>

      <Dialog open={mfaCount !== null} onClose={closeMfa} title={t.mfa.confirmTitle} busy={saving}>
        {mfaCount && (
          <div className="space-y-5">
            <div role="status" className="space-y-5 text-sm">
              <p className="text-fg">
                {mfaCount.state === "loading" ? t.mfa.loading : mfaCount.state === "ready" ? t.mfa.withoutFactor(mfaCount.count) : ""}
              </p>
              {mfaCount.state === "ready" && <p className="text-fg-muted">{t.mfa.withFactor}</p>}
            </div>
            {mfaCount.state === "error" && (
              <p role="alert" className="text-sm text-danger-fg">
                {mfaCount.error}
              </p>
            )}
            <div className="flex flex-wrap gap-3 pt-1">
              <Button className="flex-1" onClick={confirmMfa} loading={saving} disabled={mfaCount.state !== "ready"}>
                {t.mfa.confirm}
              </Button>
              <Button variant="secondary" onClick={closeMfa} disabled={saving}>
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
  const errorId = useId();
  const [reach, setReach] = useState<Count | null>(null);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Which read of the reach is current: closing the confirmation moves it on, so a late answer is dropped.
  const reachRead = useRef(0);
  const confirmRef = useRef<HTMLButtonElement>(null);

  // A refused request: the focus goes back to «Pedir el cambio», enabled again, next to the alert.
  useEffect(() => {
    if (error && !sending) confirmRef.current?.focus();
  }, [error, sending]);

  function close() {
    reachRead.current += 1;
    setReach(null);
  }

  async function open() {
    const current = (reachRead.current += 1);
    setError(null);
    setReach({ state: "loading" });
    const read = await readLoginPolicyCountAction({
      count: "password_change_reach",
    }).catch(() => ({
      success: false as const,
      error: t.errors.countError,
    }));
    if (current !== reachRead.current) return;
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
    <section aria-labelledby={headingId} data-glass-card className={CARD}>
      <h2 id={headingId} className="text-base font-semibold text-fg">
        {t.requestAll.heading}
      </h2>
      <p className="text-sm text-fg-muted">{t.requestAll.description}</p>
      <Button variant="secondary" onClick={open}>
        {t.requestAll.open}
      </Button>
      <Dialog open={reach !== null} onClose={close} title={t.requestAll.confirmTitle} busy={sending}>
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
              <p id={errorId} role="alert" className="text-sm text-danger-fg">
                {error}
              </p>
            )}
            <div className="flex flex-wrap gap-3 pt-1">
              <Button
                ref={confirmRef}
                className="flex-1"
                onClick={confirm}
                aria-describedby={error ? errorId : undefined}
                loading={sending}
                disabled={reach.state !== "ready" || reach.count === 0}
              >
                {t.requestAll.confirm}
              </Button>
              <Button variant="secondary" onClick={close} disabled={sending}>
                {t.cancel}
              </Button>
            </div>
          </div>
        )}
      </Dialog>
    </section>
  );
}
