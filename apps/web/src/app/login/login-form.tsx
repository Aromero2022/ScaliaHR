"use client";

import { useState } from "react";
import { rememberCompanyCode, signIn } from "./actions";
import { PASSWORD_CHANGE_PATH } from "@/lib/auth/mfa-policy";
import { fullNavigate } from "@/lib/navigation/full-reload";
import { messages } from "@/lib/i18n/es-MX";
import { Button } from "@/components/ui/button";
import { InputField } from "@/components/ui/field";
import { BrandMark, DpcsSlot, LoginBackground } from "@/components/login-brand";
import type { LoginBrandView } from "@/lib/theme/login-brand-view";

const t = messages.login;

interface LoginFormProps {
  showCompanyCode: boolean;
  demoHint?: string | null;
  /** D18 (PR 7c): the subdomain's published brand, or null for Scalia's. */
  brand?: LoginBrandView | null;
}

export default function LoginForm({ showCompanyCode, demoHint = null, brand = null }: LoginFormProps) {
  const [companyCode, setCompanyCode] = useState("");
  const [identifier, setIdentifier] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  // D68 (PR 6c): an employee number signs in only with the tenant named first (D21), by the subdomain or by a
  // company code typed here. The field says what it takes from that alone, never from the tenant's policy,
  // so the page still reads nothing about any tenant; the server applies the policy. On the app host the
  // submit stores the code typed first (rememberCompanyCode; an empty field clears a remembered one), so the
  // tenant the server reads is always the one this field shows.
  const withTenant = !showCompanyCode || companyCode.trim() !== "";

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    setLoading(true);

    if (showCompanyCode) {
      const saved = await rememberCompanyCode(companyCode);
      if (saved.error) {
        setError(saved.error);
        setLoading(false);
        return;
      }
    }

    const result: Awaited<ReturnType<typeof signIn>> = await signIn({ identifier, password }).catch(() => ({ error: t.genericError }));

    if (result.error) {
      setError(result.error);
      setLoading(false);
    } else if (result.notice) {
      // D68 (PR 6e-3): HR reset the person's MFA. A full load of the first page (the step, the change or
      // /dashboard, as the server read it), which says the notice once (D70).
      fullNavigate(result.notice.path, result.notice.text);
    } else if (result.passwordChange) {
      // D68 (PR 6b-2, decision 8): a full load, so the first page reads the token that carries the claim.
      fullNavigate(PASSWORD_CHANGE_PATH);
    } else {
      // D18 (PR 7h-1): a full load too, so <html> comes with this person's theme and preferences, not the last page's.
      fullNavigate("/dashboard");
    }
  }

  return (
    <main className="relative isolate flex min-h-screen items-center justify-center px-4">
      <LoginBackground brand={brand} />
      <div className="w-full max-w-md space-y-8">
        {/* With the company's background the name and the tagline sit on a solid surface too (WCAG 1.4.3): an
            uploaded image guarantees no contrast. */}
        <div data-login-header="" className={brand?.background ? "rounded-2xl bg-surface px-6 py-4 text-center break-words" : "text-center break-words"}>
          <BrandMark brand={brand} as="h1" className="text-3xl font-bold tracking-tight text-fg" />
          <p className="mt-2 text-sm text-fg-muted">
            {messages.app.tagline}
          </p>
        </div>

        <form
          onSubmit={handleSubmit}
          className="rounded-2xl border border-line bg-surface p-8 shadow-xl"
        >
          <h2 className="mb-6 text-lg font-semibold text-fg">
            {t.heading}
          </h2>

          {error && (
            <div role="alert" className="mb-4 rounded-lg border border-danger-line bg-danger-subtle px-4 py-3 text-sm text-danger-fg">
              {error}
            </div>
          )}

          <div className="space-y-5">
            {showCompanyCode && (
              <InputField
                label={t.companyCode}
                type="text"
                autoComplete="organization"
                value={companyCode}
                onChange={(e) => setCompanyCode(e.target.value)}
                placeholder={t.companyCodePlaceholder}
              />
            )}
            <InputField
              label={withTenant ? t.identifier : t.email}
              type={withTenant ? "text" : "email"}
              autoComplete="username"
              autoCapitalize="none"
              spellCheck={false}
              required
              value={identifier}
              onChange={(e) => setIdentifier(e.target.value)}
              placeholder={withTenant ? t.identifierPlaceholder : t.emailPlaceholder}
            />
            <InputField
              label={t.password}
              type="password"
              autoComplete="current-password"
              required
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              placeholder={t.passwordPlaceholder}
            />
            <Button type="submit" loading={loading} className="w-full">
              {loading ? t.submitting : t.submit}
            </Button>
          </div>

          {/* D68 (PR 6d-2): after the submit, so the keyboard reaches «Iniciar sesión» first. */}
          <p className="mt-4 text-center text-sm">
            <a href="/login/forgot" className="inline-flex min-h-11 items-center font-medium text-accent-fg underline underline-offset-4">
              {t.forgotLink}
            </a>
          </p>

          {/* D41: only on a local stack, from the server variable SCALIA_DEMO_LOGIN_HINT. */}
          {demoHint && (
            <p data-demo-login-hint="" className="mt-4 text-center text-xs text-fg-subtle">
              {t.demoHint(demoHint)}
            </p>
          )}
        </form>

        <DpcsSlot />
      </div>
    </main>
  );
}
