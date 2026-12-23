import type { PresetId } from "./tokens";

// D18 (Phase 11, PR 7c): what the login and «Olvidé mi contraseña» show of a
// tenant's published brand, read on its subdomain only (login-brand.ts). Types
// only, so the client forms import nothing that reads the database.

export interface LoginBrandView {
  /** The company's name: the logo's text alternative (the user's answer 7). */
  tenantName: string;
  presetId: PresetId;
  /** /login/brand/<fileId>/<sha256> of each file the published version names, or null. */
  logoLight: string | null;
  logoDark: string | null;
  background: string | null;
  /** PR 7e-2a: /login/brand/<fileId>/<sha256> of the favicon, the tab's icon on the subdomain's pages, or null. */
  favicon: string | null;
  /** The published brand values as stored (PR 7d); page-theme.ts checks them before any CSS uses them. */
  theme: { primary: string | null; secondary: string | null; font: string | null };
}
