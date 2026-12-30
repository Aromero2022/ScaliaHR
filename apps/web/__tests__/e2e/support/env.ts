// D44: what scripts/e2e-accounts.mjs leaves in E2E_PRIVATE_DIR for this run.
// That folder is outside the repository and the artifacts; nothing read from
// it goes into a test title, a log line, a report or a screenshot.
import { appendFileSync, readFileSync } from "node:fs";
import path from "node:path";
import type { Locator, Page } from "@playwright/test";

export type AccountKey =
  | "empleada"
  | "admin"
  | "adminSinFactor"
  | "aprobador"
  | "delegada"
  | "jefe"
  | "reasignada"
  | "avisada"
  | "aprobadoraCambios"
  | "cambioContrasena"
  | "bloqueada"
  | "temporal"
  | "enlace"
  | "sinMfa"
  | "escritorCampos"
  | "preferencias"
  | SuiteAdminKey;
/**
 * D66 (PR 5c): the administrator of each suite that reads «Gestionar datos» or the Picklist Center, as
 * E2E_SUITE_ADMINS in scripts/e2e-accounts.mjs names them (__tests__/scripts/e2e-suite-admins.test.ts checks
 * that both lists agree). login.setup.ts signs each one in. D18 (PR 7c): adminTema is an employee with the theme's key
 * alone, not hr_admin, and so is adminAsistente (PR 7g-3); she signs in the same way (an administrator-category key asks AAL2 everywhere, D63 G4).
 */
export const SUITE_ADMIN_KEYS = [
  "adminMotivos",
  "adminDatosOrg",
  "adminPicklists",
  "adminLector",
  "adminCamposPicklist",
  "adminPuestos",
  "adminConfigurar",
  "adminDetenidas",
  "adminAvisos",
  "adminPendientes",
  "adminEmpresa",
  "adminPasoMfa",
  "cambioContrasena",
  "adminAcceso",
  "adminCuentas",
  "olvideContrasena",
  "adminReseteo",
  "adminEnlace",
  "adminMfa",
  "adminTema",
  "adminVidrio",
  "adminAsistente",
] as const;
export type SuiteAdminKey = (typeof SUITE_ADMIN_KEYS)[number];
type Account = { email: string; userId: string; totp?: { secret: string } };
/** D46: what the e2e saves on demo data (scripts/e2e-accounts.mjs undoes it after the run). */
/** reason: the e2e event_reason value's es-MX label; reasonCode: its code (D65, PR 4b). */
type DemoWrites = { jobChangeEmployeeId: string; reason: string; reasonCode: string; skillName: string };
/** D59 (PR 3): the requests the setup starts for the inbox e2e, by letter; E and F are ⌘K's (PR 5). */
type InboxRequests = { a: string; b: string; c: string; d: string; e: string; f: string };
/** D59 (PR 4): the signed unsubscribe link of the employee's sent notice (a secret of the run). */
type Unsubscribe = { token: string };
/** D66 (PR 5h): reason: the reason's es-MX label; reasonCode: its code. */
type PendingChange = { subjectId: string; reason: string; reasonCode: string };
/** D59 (PR 6b): the requests that wait on the manager's approval on the Home, the oldest first. */
type HomeRequests = string[];
type Accounts = {
  password: string;
  accounts: Record<AccountKey, Account>;
  demo: DemoWrites;
  inbox: InboxRequests;
  home: HomeRequests;
  /** D66 (PR 5f): the request whose only step nobody can approve (E2E_STALLED). */
  stalled: string;
  unsubscribe: Unsubscribe;
  /** D66 (PR 5h): whose job change waits for approval, and the reason whose workflow approves it (E2E_APROBACION). */
  pending: PendingChange;
  /** D73 (PR 127): whose job record escritorCampos changes with E2E_ARRASTRE's role. */
  arrastre: { subjectId: string };
  /** D18 (PR 7f-3): the request and the workflow's draft that the walk with Glass opens by id (E2E_VIDRIO). */
  vidrio: { requestId: string; definitionId: string };
  /** D64 (PR 3d): what module-off.spec.ts writes for the employee, and the cleanup takes away (E2E_MODULE_OFF). */
  moduleOff: { goal: string; feedback: string; performance: number; potential: number };
};

function privateDir(): string {
  const dir = process.env.E2E_PRIVATE_DIR;
  if (!dir) throw new Error("E2E_PRIVATE_DIR is not set: run the suite with npm run e2e (scripts/e2e.sh)");
  return dir;
}

let cached: Accounts | null = null;
export function e2eAccounts(): Accounts {
  cached ??= JSON.parse(readFileSync(path.join(privateDir(), "accounts.json"), "utf-8")) as Accounts;
  return cached;
}

/** The browser session of an account after its login test, kept with the secrets. */
export function storageStatePath(key: Exclude<AccountKey, "adminSinFactor">): string {
  return path.join(privateDir(), `state-${key}.json`);
}

/**
 * A secret a test saw on screen (the enrollment page's), so the artifact scan looks for it too.
 * D72: never pass one to a matcher (toHaveText(secret), toBe(secret)): a shard's blob report
 * keeps each matcher's expected value, which the HTML report does not. Compare it with ===
 * or includes() and assert the boolean. The same goes for Auth's session tokens, which no
 * spec registers (session-window.spec.ts compares them outside the matcher).
 */
export function registerSecret(value: string): void {
  if (value.length < 16) throw new Error("refusing to register a secret too short to scan for");
  appendFileSync(path.join(privateDir(), "runtime-secrets.txt"), `${value}\n`, { mode: 0o600 });
}

export function artifactsDir(): string {
  return process.env.E2E_ARTIFACTS_DIR ?? path.join(__dirname, "..", "..", "..", "e2e-artifacts");
}

/**
 * Types a secret without Playwright's fill(), whose step title carries the
 * value ('Fill "…"') into the report. The native setter plus an input event
 * is what React reads from a keystroke; the step shows up as "Evaluate".
 */
export async function fillSecret(field: Locator, value: string): Promise<void> {
  await field.focus();
  await field.evaluate((element, secret) => {
    const input = element as HTMLInputElement;
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, secret);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  }, value);
}

/**
 * Signs in through the login form and waits for the page it lands on. A
 * failing expect() copies the page into the report as an ARIA snapshot, and
 * that snapshot shows what a password field holds. So the wait is
 * waitForURL(), which adds no snapshot, and if the page stays on /login the
 * password field is emptied before anything else can fail. The password is
 * the run's, unless `secret` gives the one a test changed it to.
 */
export async function signIn(page: Page, email: string, landing: RegExp, secret = e2eAccounts().password): Promise<void> {
  const form = page.locator("form");
  await form.getByLabel("Código de empresa (opcional)").fill("acme-corp");
  await form.getByLabel("Correo o número de empleado").fill(email);
  const password = form.getByLabel("Contraseña");
  await fillSecret(password, secret);
  await form.getByRole("button", { name: "Iniciar sesión" }).click();
  try {
    await page.waitForURL(landing, { timeout: 15_000 });
  } finally {
    if (new URL(page.url()).pathname === "/login") await fillSecret(password, "");
  }
}
