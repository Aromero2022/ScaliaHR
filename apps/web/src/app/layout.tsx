import type { Metadata, Viewport } from "next";
import { connection } from "next/server";
import { getDisplayPreferences } from "@/lib/auth/current-user";
import { DEFAULT_DISPLAY_PREFERENCES, displayAttributes } from "@/lib/preferences/display";
import { themeAttributes } from "@/lib/theme";
import { getPageTheme } from "@/lib/theme/page-theme";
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
  // D18 (PR 7c): the published preset of the tenant, or Clean (page-theme.ts).
  const theme = await getPageTheme();
  // D18, D40 (PR 7h-1): how the person chose to see the app, read with their session. From the server, so the first
  // paint is already theirs and no script changes it; the defaults, which follow the device, when it cannot be read.
  const preferences = (await getDisplayPreferences()) ?? DEFAULT_DISPLAY_PREFERENCES;
  return (
    <html lang="es-MX" className={FONT_VARIABLES} {...themeAttributes(theme.presetId, theme.glassVariant)} {...displayAttributes(preferences)}>
      <head>
        <ThemeStyle css={theme.css} />
        {/* D18 (PR 7e-2a): the tenant's favicon, always a PNG; none keeps the browser's own. */}
        {theme.favicon && <link rel="icon" type="image/png" href={theme.favicon} />}
      </head>
      <body className="bg-canvas font-sans text-fg antialiased">{children}</body>
    </html>
  );
}
