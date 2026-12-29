import type { Metadata } from "next";
import { PasswordChangeForm } from "@/components/auth/password-change-form";
import { PageLoadError } from "@/components/ui/load-error";
import { BackIcon } from "@/components/ui/icons";
import { passwordRulesHint, requireMfaStepForPasswordChange } from "@/lib/auth/password-change-page";
import { safeError } from "@/lib/errors/safe-error";
import { messages } from "@/lib/i18n/es-MX";
import { requireAuth } from "@/lib/supabase/claims";
import { changePassword } from "@/app/password-change/actions";

// D68 (Phase 11 PR 6b-2, item 4): «Cambiar contraseña» in «Mi perfil». The
// person's own setting: no can(). The MFA step first when the account has a
// verified factor (Auth refuses the change below AAL2 then).
const t = messages.passwordChange;
const HERE = "/profile/password";

export const metadata: Metadata = { title: `${t.heading} · ${messages.app.name}` };

export default async function ProfilePasswordPage() {
  const claims = await requireAuth();
  await requireMfaStepForPasswordChange(claims, HERE);

  let rulesHint: string;
  try {
    rulesHint = await passwordRulesHint(claims);
  } catch (error) {
    return <PageLoadError title={t.heading} message={await safeError("auth.password_change_page", error, messages.common.pageLoadError)} />;
  }

  return (
    <div className="mx-auto max-w-md space-y-section">
      {/* A full load, as the link that opened this page (profile/page.tsx). */}
      <a href="/profile" data-glass-strip className="inline-flex min-h-11 items-center text-sm font-medium text-accent-fg underline-offset-4 hover:underline">
        <BackIcon className="mr-1 h-3.5 w-3.5" />
        {t.back}
      </a>
      <div data-glass-strip>
        <h1 className="text-2xl font-bold text-fg">{t.heading}</h1>
        <p className="mt-1 text-sm text-fg-muted">{t.subheading}</p>
      </div>
      <div data-glass-strip>
        <PasswordChangeForm action={changePassword} rulesHint={rulesHint} email={claims.email} doneHref="/profile" here={HERE} />
      </div>
    </div>
  );
}
