import type { Metadata } from "next";
import { notFound, redirect } from "next/navigation";
import { PasswordChangeForm } from "@/components/auth/password-change-form";
import { SignOutButton } from "@/components/navigation/app-navigation";
import { ReloadNotice } from "@/components/navigation/reload-notice";
import { LoadError } from "@/components/ui/load-error";
import { MotionProvider } from "@/components/ui/motion";
import { ToastProvider } from "@/components/ui/toast";
import { PASSWORD_CHANGE_PATH } from "@/lib/auth/mfa-policy";
import { passwordRulesHint, requireMfaStepForPasswordChange, temporaryPasswordNotice } from "@/lib/auth/password-change-page";
import { stepTenantRefused } from "@/lib/auth/session-tenant";
import { safeError } from "@/lib/errors/safe-error";
import { messages } from "@/lib/i18n/es-MX";
import { requireAuth } from "@/lib/supabase/claims";
import { changePassword } from "./actions";

// D68 (Phase 11 PR 6b-2, item 4): the required change of password, outside
// (protected). While the token carries password_change_required it has no
// tenant and opens no data: the middleware sends every other path here, and
// this page has no menu and reads nothing of the tenant but the rules of its
// passwords (through the person's account, lib/auth/login-policy.ts). A token
// without the claim has nothing to do here. The step refuses a suspended
// tenant, as the MFA step does. D68 (PR 6d-2): after a reset link the same
// page asks for no current password. D68 (PR 6e-1): after HR's temporary
// password it says so, and when that password expires. D68 (PR 6e-3): it is
// the first page of a sign-in with a required change, so it says the notice of
// an MFA reset left for it (ReloadNotice, D70), as the protected layout does.
const t = messages.passwordChange;

export const metadata: Metadata = { title: `${t.requiredHeading} · ${messages.app.name}` };

export default async function RequiredPasswordChangePage() {
  const claims = await requireAuth();
  if (!claims.passwordChange) redirect("/dashboard");
  if (await stepTenantRefused(claims)) notFound();
  await requireMfaStepForPasswordChange(claims, PASSWORD_CHANGE_PATH);
  // D68 (PR 6d-2): the session began with a reset link: no current password.
  const reset = !claims.mfaStep && claims.passwordReset === true;

  let rulesHint: string | null = null;
  let loadError: string | null = null;
  const notice = reset ? null : await temporaryPasswordNotice(claims);
  try {
    rulesHint = await passwordRulesHint(claims);
  } catch (error) {
    loadError = await safeError("auth.password_change_page", error, messages.common.pageLoadError);
  }

  return (
    <MotionProvider>
    <ToastProvider>
    <ReloadNotice />
    <div className="min-h-dvh bg-canvas">
      {/* As in protected-shell: the header's «Cerrar sesión» comes before the form, and the link shows under the bar (PR 7d-2), on its box (PR 7e-2a). */}
      <div
        data-skip-link
        className="focus-within:fixed focus-within:top-[calc(var(--app-header-height)+0.5rem)] focus-within:left-3 focus-within:z-(--z-skip-link) focus-within:rounded-xl focus-within:bg-surface focus-within:p-1.5 focus-within:shadow-lg"
      >
        <a href="#contenido" className="sr-only focus:not-sr-only focus:block focus:rounded-lg focus:px-4 focus:py-3 focus:text-sm focus:font-semibold focus:text-fg">
          Saltar al contenido
        </a>
      </div>
      <header data-app-header className="sticky top-0 z-(--z-app-header) flex h-(--app-header-height) items-center gap-3 border-b border-line bg-header px-4 md:px-6">
        <div className="flex h-8 w-8 items-center justify-center rounded-lg bg-accent text-sm font-bold text-on-accent" aria-hidden="true">
          S
        </div>
        <span className="text-lg font-bold text-on-header">{messages.app.name}</span>
        <div className="ml-auto">
          <SignOutButton />
        </div>
      </header>
      <main id="contenido" tabIndex={-1} className="mx-auto max-w-md space-y-section px-4 py-12 focus:outline-none">
        <div>
          <h1 className="text-2xl font-bold text-fg">{reset ? t.resetHeading : t.requiredHeading}</h1>
          <p className="mt-1 text-sm text-fg-muted">{reset ? t.resetIntro : t.requiredIntro}</p>
        </div>
        {notice && <p className="rounded-lg border border-line bg-surface px-4 py-2 text-sm text-fg">{notice}</p>}
        {rulesHint === null ? (
          <LoadError message={loadError ?? messages.common.pageLoadError} />
        ) : (
          <PasswordChangeForm
            action={changePassword}
            rulesHint={rulesHint}
            email={claims.email}
            doneHref="/dashboard"
            here={PASSWORD_CHANGE_PATH}
            reset={reset}
          />
        )}
      </main>
    </div>
    </ToastProvider>
    </MotionProvider>
  );
}
