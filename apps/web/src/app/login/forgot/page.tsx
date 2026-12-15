import type { Metadata } from "next";
import { headers } from "next/headers";
import { messages } from "@/lib/i18n/es-MX";
import { isTenantHost } from "@/lib/tenant/host";
import ForgotPasswordForm from "./forgot-form";

// D68 (Phase 11 PR 6d-2): «Olvidé mi contraseña». A public page (under /login),
// like the login: on a tenant subdomain the host names the company (D21); on
// the app host the person may type its code. It reads nothing about any tenant.
export const metadata: Metadata = { title: `${messages.passwordReset.title} · ${messages.app.name}` };

export default async function ForgotPasswordPage() {
  const host = (await headers()).get("host");
  return <ForgotPasswordForm showCompanyCode={!isTenantHost(host)} />;
}
