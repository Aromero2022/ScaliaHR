"use client";

import { useEffect, useRef, useState, type FormEvent } from "react";
import { Button } from "@/components/ui/button";
import { InputField } from "@/components/ui/field";
import { BrandMark, DpcsSlot, LoginBackground } from "@/components/login-brand";
import type { LoginBrandView } from "@/lib/theme/login-brand-view";
import { messages } from "@/lib/i18n/es-MX";
import { rememberCompanyCode, requestPasswordReset } from "../actions";

// D68 (Phase 11 PR 6d-2): the request of a reset link. The answer is the same
// whether or not the account exists (decision 16): once sent, the form gives
// way to that message, which takes the focus, with the way back to the login.
// As on the login form, the identifier's label follows only whether a tenant
// is named (the subdomain or the company code typed here), never its policy.
const t = messages.passwordReset;
const tl = messages.login;

interface ForgotPasswordFormProps {
  showCompanyCode: boolean;
  /** D18 (PR 7c): the subdomain's published brand, or null for Scalia's. */
  brand?: LoginBrandView | null;
}

export default function ForgotPasswordForm({ showCompanyCode, brand = null }: ForgotPasswordFormProps) {
  const [companyCode, setCompanyCode] = useState("");
  const [identifier, setIdentifier] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const [sent, setSent] = useState(false);
  const alertRef = useRef<HTMLDivElement>(null);
  const sentRef = useRef<HTMLDivElement>(null);
  const withTenant = !showCompanyCode || companyCode.trim() !== "";

  useEffect(() => {
    if (error) alertRef.current?.focus();
  }, [error]);

  useEffect(() => {
    if (sent) sentRef.current?.focus();
  }, [sent]);

  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    setError(null);
    setSending(true);

    if (showCompanyCode) {
      const saved = await rememberCompanyCode(companyCode).catch(() => ({ error: t.notSent }));
      if (saved.error) {
        setError(saved.error);
        setSending(false);
        return;
      }
    }

    const result: Awaited<ReturnType<typeof requestPasswordReset>> = await requestPasswordReset({ identifier }).catch(() => ({
      error: t.notSent,
    }));
    setSending(false);
    if (result.sent) setSent(true);
    else setError(result.error ?? t.notSent);
  }

  return (
    <main className="relative isolate flex min-h-screen items-center justify-center px-4">
      <LoginBackground brand={brand} />
      <div className="w-full max-w-md space-y-8">
        {/* With the company's background the name and the tagline sit on a solid surface too (WCAG 1.4.3): an
            uploaded image guarantees no contrast. */}
        <div data-login-header="" className={brand?.background ? "rounded-2xl bg-surface px-6 py-4 text-center break-words" : "text-center break-words"}>
          <BrandMark brand={brand} as="p" className="text-3xl font-bold tracking-tight text-fg" />
        </div>

        <div className="rounded-2xl border border-line bg-surface p-8 shadow-xl">
          <h1 className="mb-2 text-lg font-semibold text-fg">{t.heading}</h1>

          {sent ? (
            <div
              ref={sentRef}
              tabIndex={-1}
              role="status"
              data-reset-sent=""
              className="space-y-4 rounded-lg border border-success-line bg-success-subtle px-4 py-3 text-sm text-success-fg focus:outline-none"
            >
              <p>{t.sent}</p>
            </div>
          ) : (
            <form onSubmit={submit} noValidate>
              <p className="mb-6 text-sm text-fg-muted">{withTenant ? t.intro : t.introEmail}</p>

              {error && (
                <div
                  ref={alertRef}
                  tabIndex={-1}
                  role="alert"
                  data-form-error=""
                  className="mb-4 rounded-lg border border-danger-line bg-danger-subtle px-4 py-3 text-sm text-danger-fg focus:outline-none"
                >
                  {error}
                </div>
              )}

              <div className="space-y-5">
                {showCompanyCode && (
                  <InputField
                    label={tl.companyCode}
                    type="text"
                    autoComplete="organization"
                    value={companyCode}
                    onChange={(e) => setCompanyCode(e.target.value)}
                    placeholder={tl.companyCodePlaceholder}
                  />
                )}
                <InputField
                  label={withTenant ? tl.identifier : tl.email}
                  type={withTenant ? "text" : "email"}
                  autoComplete="username"
                  autoCapitalize="none"
                  spellCheck={false}
                  required
                  maxLength={254}
                  value={identifier}
                  onChange={(e) => setIdentifier(e.target.value)}
                  placeholder={withTenant ? tl.identifierPlaceholder : tl.emailPlaceholder}
                />
                <Button type="submit" loading={sending} className="w-full">
                  {sending ? t.submitting : t.submit}
                </Button>
              </div>
            </form>
          )}

          {/* A full load of the login (D59): nothing of this page is kept. */}
          <p className="mt-6 text-center text-sm">
            <a href="/login" className="inline-flex min-h-11 items-center font-medium text-accent-fg underline underline-offset-4">
              {t.back}
            </a>
          </p>
        </div>

        <DpcsSlot />
      </div>
    </main>
  );
}
