import type { LoginBrandView } from "@/lib/theme/login-brand-view";
import { messages } from "@/lib/i18n/es-MX";

// D18 (Phase 11, PR 7c): the brand of the login and «Olvidé mi contraseña» on
// a tenant's subdomain, when its published version has the opt-in (the user's
// answers 1, 3, 6 and 7), and the privacy notice's fixed place (answer 2).
// Without a brand (the app host, a tenant without the opt-in, a subdomain that
// does not exist) the pages show Scalia's name, as before. The images come from
// /login/brand/<fileId>/<sha256>; with both logos, globals.css shows the one
// of the page's mode (data-brand-logo), and the other is out of the
// accessibility tree (display: none).

/* eslint-disable @next/next/no-img-element -- the files come from /login/brand, which the server checks; next/image would fetch them again through its optimizer. */

/** The company's logo with its name as text alternative, or Scalia HR's name. */
export function BrandMark({
  brand,
  as: Tag,
  className,
}: {
  brand: Pick<LoginBrandView, "tenantName" | "logoLight" | "logoDark"> | null;
  as: "h1" | "p";
  className: string;
}) {
  const light = brand?.logoLight ?? null;
  const dark = brand?.logoDark ?? null;
  if (!brand || (!light && !dark)) return <Tag className={className}>{messages.app.name}</Tag>;
  const logo = "mx-auto h-12 w-auto max-w-full object-contain";
  return (
    <Tag className="flex justify-center">
      {light && <img src={light} alt={brand.tenantName} data-brand-logo={dark ? "light" : undefined} className={logo} />}
      {dark && <img src={dark} alt={brand.tenantName} data-brand-logo={light ? "dark" : undefined} className={logo} />}
    </Tag>
  );
}

/**
 * The company's login background: decorative, behind the page's content (the
 * page's <main> is relative and isolated), never under the form or the
 * privacy notice, which keep their solid surface.
 */
export function LoginBackground({ brand }: { brand: Pick<LoginBrandView, "background"> | null }) {
  if (!brand?.background) return null;
  return (
    <img
      src={brand.background}
      alt=""
      aria-hidden="true"
      data-brand-background=""
      className="pointer-events-none absolute inset-0 -z-10 h-full w-full object-cover"
    />
  );
}

/**
 * The privacy notice's place (DPCS): after the form, always, with or without a
 * brand, on the solid surface that neither a preset nor the background covers.
 * PR 9 puts the notice in it.
 */
export function DpcsSlot() {
  return (
    <section
      aria-labelledby="dpcs-slot-heading"
      data-dpcs-slot=""
      className="min-h-16 rounded-xl border border-line bg-surface px-4 py-3 text-sm text-fg"
    >
      <h2 id="dpcs-slot-heading" className="font-semibold">
        {messages.login.privacyNotice}
      </h2>
    </section>
  );
}
