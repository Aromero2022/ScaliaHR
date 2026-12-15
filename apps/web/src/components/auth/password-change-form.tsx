"use client";

import { useEffect, useRef, useState, type FormEvent } from "react";
import { Button, ButtonLink, buttonClassName } from "@/components/ui/button";
import { InputField } from "@/components/ui/field";
import type { PasswordChangeField, PasswordChangeResult } from "@/lib/auth/password-change";
import { safeNextPath } from "@/lib/auth/next-path";
import { messages } from "@/lib/i18n/es-MX";
import { fullNavigate } from "@/lib/navigation/full-reload";

// D68 (Phase 11 PR 6b-2, item 4): the form of «Cambiar contraseña» and of the
// required change. The rules come from the page as one sentence (the new
// password's hint): the policy never travels in an action's answer, which
// carries rule codes only. An error of one field goes under that field and
// the focus moves there; any other error is an alert that takes the focus,
// so the link to the MFA step (or to the login, once the session ended) is the
// next stop of the keyboard. After the change the next page loads in full
// (fullNavigate): the session was renewed and that page reads it from the
// start. If it could not be renewed the session ended: the form gives way to
// a message that takes the focus, with the link to the login (or, when the
// change was not recorded either, stays with an alert that has that link).
// D68 (PR 6d-2): after a reset link (`reset`) there is no current password.
const t = messages.passwordChange;

type Values = Record<PasswordChangeField, string>;
type Failure = Extract<PasswordChangeResult, { ok: false }>;

interface PasswordChangeFormProps {
  /** The page's Server Action (changeOwnPassword behind it; resetOwnPassword after a reset link). */
  action: (input: Values | Omit<Values, "currentPassword">) => Promise<PasswordChangeResult>;
  /** The tenant's rules over the platform's floor, as a sentence (passwordRulesHint). */
  rulesHint: string;
  /** The account's email, for password managers (a hidden username field). */
  email: string;
  /** The page to load once the password is changed. */
  doneHref: string;
  /** This page, where the MFA step comes back to. */
  here: string;
  /** D68 (PR 6d-2): after a reset link: no current password, and the reset's own messages. */
  reset?: boolean;
}

export function PasswordChangeForm({ action, rulesHint, email, doneHref, here, reset = false }: PasswordChangeFormProps) {
  const [values, setValues] = useState<Values>({ currentPassword: "", newPassword: "", confirmPassword: "" });
  const [saving, setSaving] = useState(false);
  const [failure, setFailure] = useState<Failure | null>(null);
  const [signedOut, setSignedOut] = useState(false);
  const alertRef = useRef<HTMLDivElement>(null);
  const signedOutRef = useRef<HTMLDivElement>(null);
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

  useEffect(() => {
    if (signedOut) signedOutRef.current?.focus();
  }, [signedOut]);

  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    setSaving(true);
    setFailure(null);
    const input = reset ? { newPassword: values.newPassword, confirmPassword: values.confirmPassword } : values;
    const result = await action(input).catch((): PasswordChangeResult => ({ ok: false, error: t.unknownOutcome }));
    if (result.ok) {
      // No notice left for a later page: the login does not show it, and the next sign-in would.
      if (result.signInAgain) setSignedOut(true);
      else fullNavigate(doneHref, reset ? t.resetSaved : t.saved);
      return;
    }
    setSaving(false);
    // A reset has no current-password field: an error for it is the form's, in the alert that takes the focus.
    setFailure(reset && result.field === "currentPassword" ? { ...result, field: undefined } : result);
  }

  function fieldError(field: PasswordChangeField): string | null {
    if (failure?.field !== field) return null;
    const rules = failure.rules ?? [];
    return rules.length ? [failure.error, ...rules.map((rule) => t.failed[rule])].join(" ") : failure.error;
  }

  const set = (field: PasswordChangeField) => (e: React.ChangeEvent<HTMLInputElement>) =>
    setValues((current) => ({ ...current, [field]: e.target.value }));

  if (signedOut) {
    return (
      <div
        ref={signedOutRef}
        tabIndex={-1}
        role="status"
        className="space-y-3 rounded-lg border border-success-line bg-success-subtle px-4 py-3 text-sm text-success-fg focus:outline-none"
      >
        <p>{reset ? t.resetSavedSignInAgain : t.savedSignInAgain}</p>
        <SignInLink />
      </div>
    );
  }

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
            <ButtonLink href={`/mfa/verify?next=${encodeURIComponent(safeNextPath(here))}`} variant="secondary">
              {t.mfaLink}
            </ButtonLink>
          )}
          {failure.signInAgain && <SignInLink />}
        </div>
      )}
      {/* For password managers: the account whose password this form changes. */}
      <input type="email" name="username" autoComplete="username" value={email} readOnly hidden />
      {!reset && (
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
      )}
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

/** A full load of the login (D59): there is no session to keep. */
function SignInLink() {
  return (
    <a href="/login" className={buttonClassName("secondary")}>
      {t.signInLink}
    </a>
  );
}
