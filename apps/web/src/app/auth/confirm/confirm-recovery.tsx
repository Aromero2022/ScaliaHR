"use client";

import { useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { PASSWORD_CHANGE_PATH } from "@/lib/auth/mfa-policy";
import { messages } from "@/lib/i18n/es-MX";
import { fullNavigate } from "@/lib/navigation/full-reload";
import { confirmRecovery, type RecoveryLinkResult } from "./actions";

// D68 (Phase 11 PR 6d-2, decision 16): reads the token from the fragment once
// and takes it out of the address bar and the history entry (replaceState)
// before anything else. The link is used only when the person presses
// «Continuar», so a mail scanner or a browser that loads the page does not
// spend it. A link Auth accepts loads the change of password in full (the
// session is new); any other answer shows why and takes the focus, with the
// way to ask for a new link. The button stays only while the same link may
// still work (the limiter or Auth failed: `retry`).
const t = messages.passwordReset;

// Auth's recovery token hash (as recoveryLink in @scaliahr/email writes it); anything else is no link to send.
const TOKEN_HASH = /^[0-9a-f]{56}$/;

export default function ConfirmRecovery() {
  const token = useRef<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [retry, setRetry] = useState(true);
  const [checking, setChecking] = useState(false);
  const alertRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    // Once per page load: the token is gone from the address after the first run.
    if (token.current !== null) return;
    const hash = window.location.hash.slice(1);
    window.history.replaceState(window.history.state, "", window.location.pathname);
    token.current = hash;
    if (!TOKEN_HASH.test(hash)) {
      setRetry(false);
      setError(t.linkInvalid);
    }
  }, []);

  useEffect(() => {
    if (error) alertRef.current?.focus();
  }, [error]);

  async function confirm() {
    if (!token.current || checking) return;
    setError(null);
    setChecking(true);
    const result = await confirmRecovery({ tokenHash: token.current }).catch(
      (): RecoveryLinkResult => ({ ok: false, error: t.linkError, retry: true }),
    );
    if (result.ok) {
      // The button stays busy while the change of password loads.
      fullNavigate(PASSWORD_CHANGE_PATH);
      return;
    }
    setChecking(false);
    setRetry(result.retry);
    setError(result.error);
  }

  return (
    <main className="flex min-h-screen items-center justify-center px-4">
      <div className="w-full max-w-md space-y-8">
        <div className="text-center">
          <p className="text-3xl font-bold tracking-tight text-fg">{messages.app.name}</p>
        </div>
        <div className="rounded-2xl border border-line bg-surface p-8 shadow-xl">
          <h1 className="mb-4 text-lg font-semibold text-fg">{t.heading}</h1>
          {error && (
            <div
              ref={alertRef}
              tabIndex={-1}
              role="alert"
              data-form-error=""
              className="mb-4 rounded-lg border border-danger-line bg-danger-subtle px-4 py-3 text-sm text-danger-fg focus:outline-none"
            >
              <p>{error}</p>
            </div>
          )}
          {retry && (
            <>
              <p className="mb-6 text-sm text-fg-muted">{t.confirmIntro}</p>
              <Button type="button" loading={checking} className="w-full" onClick={confirm}>
                {checking ? t.checking : t.confirm}
              </Button>
            </>
          )}
          {error && (
            <p className="mt-6 text-center text-sm">
              {/* Full loads (D59): there is no session to keep. */}
              <a href="/login/forgot" className="inline-flex min-h-11 items-center font-medium text-accent-fg underline underline-offset-4">
                {t.requestAgain}
              </a>
            </p>
          )}
        </div>
      </div>
    </main>
  );
}
