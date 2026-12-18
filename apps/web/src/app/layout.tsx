import type { Metadata, Viewport } from "next";
import { headers } from "next/headers";
import { connection } from "next/server";
import { NONCE_HEADER } from "@/lib/security/csp";
import { DEFAULT_THEME_ATTRIBUTES, THEME_BOOT_SCRIPT } from "@/lib/theme";
import { ThemeStyle } from "@/components/theme-style";
import { messages } from "@/lib/i18n/es-MX";
import { FONT_VARIABLES } from "./fonts";
import "./globals.css";

export const metadata: Metadata = {
  title: messages.app.name,
  description: messages.app.tagline,
};

// D41: viewport-fit=cover lets the mobile dock pad itself with env(safe-area-inset-bottom).
export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
  viewportFit: "cover",
};

export default async function RootLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  // D29: every page renders per request, so Next.js can put the request's CSP
  // nonce on its scripts. A page prerendered at build time would carry none.
  await connection();
  const nonce = (await headers()).get(NONCE_HEADER) ?? undefined;
  return (
    // The boot script may change data-theme and data-contrast before React
    // hydrates, so those attributes may differ from the server's.
    <html lang="es-MX" className={FONT_VARIABLES} {...DEFAULT_THEME_ATTRIBUTES} suppressHydrationWarning>
      <head>
        {/* D40: a stored theme choice, applied before the first paint, with the CSP nonce (D29). */}
        <script nonce={nonce} dangerouslySetInnerHTML={{ __html: THEME_BOOT_SCRIPT }} />
        <ThemeStyle />
      </head>
      <body className="bg-canvas font-sans text-fg antialiased">{children}</body>
    </html>
  );
}
