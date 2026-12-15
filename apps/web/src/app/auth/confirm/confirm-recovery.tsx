"use client";

import { useEffect, useRef, useState } from "react";
import { PASSWORD_CHANGE_PATH } from "@/lib/auth/mfa-policy";
import { messages } from "@/lib/i18n/es-MX";
import { fullNavigate } from "@/lib/navigation/full-reload";
import { confirmRecovery, type RecoveryLinkResult } from "./actions";

// D68 (Phase 11 PR 6d-2): reads the token from the fragment once, takes it out
// of the address bar and the history entry (replaceState) before anything
// else, and posts it to confirmRecovery. A link Auth accepts loads the change
// of password in full (the session is new); any other shows why, which takes
// the focus, with the way to ask for a new link.
const t = messages.passwordReset;

export default function ConfirmRecovery() {
  const [error, setError] = useState<string | null>(null);
  const started = useRef(false);
  const alertRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    // Once per page load: the token is gone from the address after the first run.
    if (started.current) return;
    started.current = true;
    const tokenHash = window.location.hash.slice(1);
    window.history.replaceState(window.history.state, "", window.location.pathname);
    confirmRecovery({ tokenHash })
      .catch((): RecoveryLinkResult => ({ ok: false, error: t.linkError }))
      .then((result) => {
        if (result.ok) fullNavigate(PASSWORD_CHANGE_PATH);
        else setError(result.error);
      });
  }, []);

  useEffect(() => {
    if (error) alertRef.current?.focus();
  }, [error]);

  return (
    <main className="flex min-h-screen items-center justify-center px-4">
      <div className="w-full max-w-md space-y-8">
        <div className="text-center">
          <p className="text-3xl font-bold tracking-tight text-fg">{messages.app.name}</p>
        </div>
        <div className="rounded-2xl border border-line bg-surface p-8 shadow-xl">
          <h1 className="mb-4 text-lg font-semibold text-fg">{t.heading}</h1>
          {error ? (
            <div
              ref={alertRef}
              tabIndex={-1}
              role="alert"
              data-form-error=""
              className="space-y-3 rounded-lg border border-danger-line bg-danger-subtle px-4 py-3 text-sm text-danger-fg focus:outline-none"
            >
              <p>{error}</p>
            </div>
          ) : (
            <p role="status" className="text-sm text-fg-muted">
              {t.checking}
            </p>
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
