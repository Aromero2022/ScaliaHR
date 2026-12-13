"use client";

import { useEffect, useRef, useState, type FormEvent } from "react";
import { Button, ButtonLink } from "@/components/ui/button";
import { InputField } from "@/components/ui/field";
import type { PasswordChangeField, PasswordChangeResult } from "@/lib/auth/password-change";
import { messages } from "@/lib/i18n/es-MX";
import { fullNavigate } from "@/lib/navigation/full-reload";

// D68 (Phase 11 PR 6b-2, item 4): the form of «Cambiar contraseña» and of the
// required change. The rules come from the page as one sentence (the new
// password's hint): the policy never travels in an action's answer, which
// carries rule codes only. An error of one field goes under that field and
// the focus moves there; any other error is an alert that takes the focus,
// so the link to the MFA step is the next stop of the keyboard. After the
// change the next page loads in full (fullNavigate): the session was renewed
// and that page reads it from the start.
const t = messages.passwordChange;

type Values = Record<PasswordChangeField, string>;
type Failure = Extract<PasswordChangeResult, { ok: false }>;

interface PasswordChangeFormProps {
  /** The page's Server Action (changeOwnPassword behind it). */
  action: (input: Values) => Promise<PasswordChangeResult>;
  /** The tenant's rules over the platform's floor, as a sentence (passwordRulesHint). */
  rulesHint: string;
  /** The account's email, for password managers (a hidden username field). */
  email: string;
  /** The page to load once the password is changed. */
  doneHref: string;
  /** This page, where the MFA step comes back to. */
  here: string;
}

export function PasswordChangeForm({ action, rulesHint, email, doneHref, here }: PasswordChangeFormProps) {
  const [values, setValues] = useState<Values>({ currentPassword: "", newPassword: "", confirmPassword: "" });
  const [saving, setSaving] = useState(false);
  const [failure, setFailure] = useState<Failure | null>(null);
  const alertRef = useRef<HTMLDivElement>(null);
  const currentRef = useRef<HTMLInputElement>(null);
  const newRef = useRef<HTMLInputElement>(null);
  const confirmRef = useRef<HTMLInputElement>(null);

  // After the render that tied the error to its field (aria-describedby), so it is read with the field. Sent with
  // Enter from that same field, the focus is already there and focus() alone fires nothing a screen reader reads:
  // it leaves and comes back.
  useEffect(() => {
    if (!failure) return;
    const refs = { currentPassword: currentRef, newPassword: newRef, confirmPassword: confirmRef };
    const target = (failure.field ? refs[failure.field] : alertRef).current;
    if (target && document.activeElement === target) target.blur();
    target?.focus();
  }, [failure]);

  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    setSaving(true);
    setFailure(null);
    const result = await action(values).catch((): PasswordChangeResult => ({ ok: false, error: t.error }));
    if (result.ok) {
      // Signed out when the session could not be renewed: the login, and the notice after it.
      fullNavigate(result.signInAgain ? "/login" : doneHref, t.saved);
      return;
    }
    setSaving(false);
    setFailure(result);
  }

  function fieldError(field: PasswordChangeField): string | null {
    if (failure?.field !== field) return null;
    const rules = failure.rules ?? [];
    return rules.length ? [failure.error, ...rules.map((rule) => t.failed[rule])].join(" ") : failure.error;
  }

  const set = (field: PasswordChangeField) => (e: React.ChangeEvent<HTMLInputElement>) =>
    setValues((current) => ({ ...current, [field]: e.target.value }));

  return (
    <form onSubmit={submit} noValidate className="space-y-5">
      {failure && !failure.field && (
        <div
          ref={alertRef}
          tabIndex={-1}
          role="alert"
          data-form-error=""
          className="space-y-3 rounded-lg border border-danger-line bg-danger-subtle px-4 py-3 text-sm text-danger-fg focus:outline-none"
        >
          <p>{failure.error}</p>
          {failure.mfaStep && (
            <ButtonLink href={`/mfa/verify?next=${encodeURIComponent(here)}`} variant="secondary">
              {t.mfaLink}
            </ButtonLink>
          )}
        </div>
      )}
      {/* For password managers: the account whose password this form changes. */}
      <input type="email" name="username" autoComplete="username" value={email} readOnly hidden />
      <InputField
        ref={currentRef}
        label={t.current}
        type="password"
        name="current-password"
        autoComplete="current-password"
        required
        maxLength={256}
        value={values.currentPassword}
        onChange={set("currentPassword")}
        error={fieldError("currentPassword")}
      />
      <InputField
        ref={newRef}
        label={t.new}
        type="password"
        name="new-password"
        autoComplete="new-password"
        required
        maxLength={256}
        value={values.newPassword}
        onChange={set("newPassword")}
        hint={rulesHint}
        error={fieldError("newPassword")}
      />
      <InputField
        ref={confirmRef}
        label={t.confirm}
        type="password"
        name="confirm-password"
        autoComplete="new-password"
        required
        maxLength={256}
        value={values.confirmPassword}
        onChange={set("confirmPassword")}
        error={fieldError("confirmPassword")}
      />
      <Button type="submit" loading={saving}>
        {saving ? t.submitting : t.submit}
      </Button>
    </form>
  );
}
