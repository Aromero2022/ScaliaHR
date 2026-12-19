import { headers } from "next/headers";
import { demoLoginHint } from "@/lib/auth/demo-hint";
import { getLoginBrand } from "@/lib/theme/login-brand";
import { isTenantHost } from "@/lib/tenant/host";
import LoginForm from "./login-form";

// On a tenant subdomain the host already names the company (D21). Demo
// credentials appear only on a local stack that sets them (D41). D18 (PR 7c):
// on a subdomain whose published version has the opt-in, its logo and
// background; on the app host never, whatever company code is typed or kept.
export default async function LoginPage() {
  const host = (await headers()).get("host");
  const onTenantHost = isTenantHost(host);
  const brand = onTenantHost ? await getLoginBrand(host) : null;
  return <LoginForm showCompanyCode={!onTenantHost} demoHint={demoLoginHint()} brand={brand} />;
}
