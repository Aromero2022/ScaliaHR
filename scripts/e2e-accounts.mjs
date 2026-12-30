// e2e accounts (D44), LOCAL stack only. Accounts linked to employees of
// the demo tenant of supabase/seed.sql, created before the Playwright run and
// deleted after it (with their sessions and MFA factors), so the run repeats
// without `supabase db reset`.
//   node scripts/e2e-accounts.mjs setup   <db-url> <supabase-url> <service-role-key> <anon-key>
//   node scripts/e2e-accounts.mjs scan    <artifacts-dir> <extract-dir>
//   node scripts/e2e-accounts.mjs scan-shape <artifacts-dir> <extract-dir>
//   node scripts/e2e-accounts.mjs cleanup <db-url>
// The password (new and random on every run), the TOTP secret, the signed
// unsubscribe link (D59, PR 4) and the browser sessions live only in E2E_PRIVATE_DIR: mode 700, outside the repository and
// outside the artifacts. Nothing here prints them. `scan` fails if any of them
// shows up in the artifacts, including inside the HTML report's embedded zip,
// and if a value shaped like a recovery token does, registered or not (D68).
import { randomBytes, randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { inflateRawSync } from "node:zlib";
import { fileURLToPath, pathToFileURL } from "node:url";
import pg from "pg";
import { generateSync } from "otplib";
import { assertLocalStack } from "../load/seed.mjs";
import { assertLocalDbUrl } from "./set-local-role-passwords.mjs";

export const E2E_EMAIL_DOMAIN = "e2e.scaliahr.test";
const DEMO_TENANT = "a0000000-0000-0000-0000-000000000001";
const employee = (n) => `e0000000-0000-0000-0000-${String(n).padStart(12, "0")}`;

/** Who signs in. Each one is an employee of the demo tenant with no account of its own. */
export const E2E_ACCOUNTS = {
  // Gabriela Morales (e11), Frontend Developer: All Employees, no admin rights.
  empleada: { email: `empleada@${E2E_EMAIL_DOMAIN}`, userId: employee(11), appRole: "employee", totp: false },
  // Ana Torres (e04), HR Director: All Administrators. hr_admin needs AAL2 everywhere.
  admin: { email: `admin@${E2E_EMAIL_DOMAIN}`, userId: employee(4), appRole: "hr_admin", totp: true },
  // Valeria Gutiérrez (e23): hr_admin without a factor, sent to the forced enrollment. D63 (G4): AAL2 goes
  // by an administrator permission, not by app_role, so the setup adds her to All Administrators.
  adminSinFactor: { email: `admin-sin-factor@${E2E_EMAIL_DOMAIN}`, userId: employee(23), appRole: "hr_admin", totp: false, adminGroup: true },
  // D59 (PR 3): Laura Díaz (e06) approves the inbox's requests; Sofía Méndez (e08) receives a delegation.
  aprobador: { email: `aprobador@${E2E_EMAIL_DOMAIN}`, userId: employee(6), appRole: "employee", totp: false },
  delegada: { email: `delegada@${E2E_EMAIL_DOMAIN}`, userId: employee(8), appRole: "employee", totp: false },
  // D59 (PR 6b): Pedro Sánchez (e05), Frontend Lead and the employee's manager, approves from the Home's «Tomar acción».
  jefe: { email: `jefe@${E2E_EMAIL_DOMAIN}`, userId: employee(5), appRole: "employee", totp: false },
  // D66 (PR 5c): one administrator per suite that reads «Gestionar datos» or the Picklist Center, each with
  // the admin's roles (hr_admin, All Administrators), TOTP and tenant. Those pages spend the reader's «api»
  // bucket (30 a minute per person and tenant) on every render, so a suite with its own account never runs
  // out on another suite's reads. E2E_SUITE_ADMINS says whose each one is.
  adminMotivos: { email: `admin-motivos@${E2E_EMAIL_DOMAIN}`, userId: employee(7), appRole: "hr_admin", totp: true, adminGroup: true },
  adminDatosOrg: { email: `admin-datos-org@${E2E_EMAIL_DOMAIN}`, userId: employee(10), appRole: "hr_admin", totp: true, adminGroup: true },
  adminPicklists: { email: `admin-picklists@${E2E_EMAIL_DOMAIN}`, userId: employee(12), appRole: "hr_admin", totp: true, adminGroup: true },
  adminLector: { email: `admin-lector@${E2E_EMAIL_DOMAIN}`, userId: employee(3), appRole: "hr_admin", totp: true, adminGroup: true },
  adminCamposPicklist: { email: `admin-campos-picklist@${E2E_EMAIL_DOMAIN}`, userId: employee(2), appRole: "hr_admin", totp: true, adminGroup: true },
  // D66 (PR 5d): the job structures' suite. Luis Ortiz (e24) is no other suite's account.
  adminPuestos: { email: `admin-puestos@${E2E_EMAIL_DOMAIN}`, userId: employee(24), appRole: "hr_admin", totp: true, adminGroup: true },
  // D66 (PR 5e): «Configurar objetos». Diego Herrera (e09) is no other suite's account.
  adminConfigurar: { email: `admin-configurar@${E2E_EMAIL_DOMAIN}`, userId: employee(9), appRole: "hr_admin", totp: true, adminGroup: true },
  // D66 (PR 5f): the stalled requests' suite. Patricia Castro (e13) is no other suite's account; she gives the
  // stalled request's step (E2E_STALLED) to Mónica Salazar (e25), whose account no other spec uses.
  adminDetenidas: { email: `admin-detenidas@${E2E_EMAIL_DOMAIN}`, userId: employee(13), appRole: "hr_admin", totp: true, adminGroup: true },
  reasignada: { email: `reasignada@${E2E_EMAIL_DOMAIN}`, userId: employee(25), appRole: "employee", totp: false },
  // D66 (PR 5g): the notices' texts and the company's defaults (/admin-center/notifications). Ricardo Flores (e14)
  // is no other suite's account; he starts E2E_PLANTILLA's requests about himself.
  adminAvisos: { email: `admin-avisos@${E2E_EMAIL_DOMAIN}`, userId: employee(14), appRole: "hr_admin", totp: true, adminGroup: true },
  // D66 (PR 5g): Elena Martínez (e01), E2E_PLANTILLA's approver. She never signs in: the engine names only a
  // person who can act, one with an account, and the e2e reads her notices in Mailpit.
  avisada: { email: `avisada@${E2E_EMAIL_DOMAIN}`, userId: employee(1), appRole: "employee", totp: false },
  // D66 (PR 5h): the changes that wait for approval. Miguel Vargas (e16) is no other suite's account; he sends
  // E2E_APROBACION's job changes, which Natalia Jiménez (e19, whose account no other spec uses) approves or rejects.
  adminPendientes: { email: `admin-pendientes@${E2E_EMAIL_DOMAIN}`, userId: employee(16), appRole: "hr_admin", totp: true, adminGroup: true },
  aprobadoraCambios: { email: `aprobadora-cambios@${E2E_EMAIL_DOMAIN}`, userId: employee(19), appRole: "employee", totp: false },
  // D68 (PR 6a): «Configuración de la empresa» (/admin-center/company-settings), which spends the reader's «api»
  // bucket on every render. Daniel Herrera (e20) is no other suite's account (E2E_LECTOR only names him as a subject).
  adminEmpresa: { email: `admin-empresa@${E2E_EMAIL_DOMAIN}`, userId: employee(20), appRole: "hr_admin", totp: true, adminGroup: true },
  // D68 (PR 6b-1): the MFA step of an administrator signing in with the company code (mfa-step.spec.ts). Carmen
  // Reyes (e17) is no other suite's account (E2E_INBOX only names her as a subject). Not e21 or e22: the stalled
  // request needs both without an account.
  adminPasoMfa: { email: `admin-paso-mfa@${E2E_EMAIL_DOMAIN}`, userId: employee(17), appRole: "hr_admin", totp: true, adminGroup: true },
  // D68 (PR 6b-2): the required change of password and «Cambiar contraseña» (password-change.spec.ts), which change
  // this account's password. Alejandro Méndez (e18) is no other suite's account (E2E_HOME and E2E_PLANTILLA only
  // name him as a subject). The suite's own administrator (E2E_SUITE_ADMINS), with TOTP: the required change waits
  // behind the MFA step, and «Cambiar contraseña» runs at AAL2, which Auth asks of an account with a factor.
  cambioContrasena: { email: `cambio-contrasena@${E2E_EMAIL_DOMAIN}`, userId: employee(18), appRole: "hr_admin", totp: true, adminGroup: true },
  // D68 (PR 6b-3): «Contraseña e inicio de sesión» (/admin-center/login-policy), which spends the reader's «api» bucket
  // on every render and changes the demo tenant's policy. Isabel Torres (e15) is no other suite's account (E2E_INBOX and
  // E2E_APROBACION only name her as a subject); e21 and e22 stay without one for the stalled request.
  adminAcceso: { email: `admin-acceso@${E2E_EMAIL_DOMAIN}`, userId: employee(15), appRole: "hr_admin", totp: true, adminGroup: true },
  // D68 (PR 6d-1): «Cuentas de usuario» (/admin-center/user-accounts), which spends the reader's «api» bucket on every
  // render. Ximena Navarro (e26) and Óscar Domínguez (e27) were added to seed.sql for this suite: she unlocks, he is the
  // account the suite locks through the login form. Neither is any other suite's account; he never gets a stored session.
  adminCuentas: { email: `admin-cuentas@${E2E_EMAIL_DOMAIN}`, userId: employee(26), appRole: "hr_admin", totp: true, adminGroup: true },
  bloqueada: { email: `bloqueada@${E2E_EMAIL_DOMAIN}`, userId: employee(27), appRole: "employee", totp: false },
  // D68 (PR 6d-2): «Olvidé mi contraseña» (password-reset.spec.ts), which locks this account in the database, asks a
  // link from the login, opens it from Mailpit and sets a new password. Renata Campos (e28) was added to seed.sql for
  // this suite and is no other suite's account. The suite's own administrator (E2E_SUITE_ADMINS), with TOTP: the
  // link's session takes the MFA step before the new password, which Auth asks at AAL2 of an account with a factor.
  olvideContrasena: { email: `olvide-contrasena@${E2E_EMAIL_DOMAIN}`, userId: employee(28), appRole: "hr_admin", totp: true, adminGroup: true },
  // D68 (PR 6e-1): HR's temporary password (admin-temporary-password.spec.ts). Paola Estrada (e29) makes it in
  // «Cuentas de usuario», the suite's own administrator (E2E_SUITE_ADMINS) with TOTP; Julio Medina (e30) signs in
  // with it by employee number and sets his own. Both were added to seed.sql for this suite and are no other suite's
  // accounts. His address is a reserved one (6c, `<random>@accounts.invalid`), made at setup: an account with no
  // email of its own is the only kind HR's temporary password is for (6e-2 sends a link to the others).
  adminReseteo: { email: `admin-reseteo@${E2E_EMAIL_DOMAIN}`, userId: employee(29), appRole: "hr_admin", totp: true, adminGroup: true },
  temporal: { email: null, reservedAddress: true, userId: employee(30), appRole: "employee", totp: false },
  // D68 (PR 6e-2): HR's one-time link (admin-reset-link.spec.ts). Bruno Salcedo (e31) asks for it in «Cuentas de
  // usuario», the suite's own administrator (E2E_SUITE_ADMINS) with TOTP; the worker emails it to Elisa Quintero
  // (e32), an address of her own, who opens it from Mailpit and sets a new password. Both were added to seed.sql for
  // this suite and are no other suite's accounts.
  adminEnlace: { email: `admin-enlace@${E2E_EMAIL_DOMAIN}`, userId: employee(31), appRole: "hr_admin", totp: true, adminGroup: true },
  enlace: { email: `enlace@${E2E_EMAIL_DOMAIN}`, userId: employee(32), appRole: "employee", totp: false },
  // D68 (PR 6e-3): HR's reset of MFA (admin-mfa-reset.spec.ts). Tomás Cordero (e33) removes the factors in «Cuentas de
  // usuario», the suite's own administrator (E2E_SUITE_ADMINS) with TOTP; Lorena Pacheco (e34), with TOTP and a reserved
  // address (6c, `<random>@accounts.invalid`, made at setup), gets the notice at her next sign-in by employee number.
  // Both were added to seed.sql for this suite and are no other suite's accounts.
  adminMfa: { email: `admin-mfa@${E2E_EMAIL_DOMAIN}`, userId: employee(33), appRole: "hr_admin", totp: true, adminGroup: true },
  sinMfa: { email: null, reservedAddress: true, userId: employee(34), appRole: "employee", totp: true },
  // D73 (PR 127): the fields a writer may see but not edit (ec-field-carry.spec.ts). Hugo Benítez (e35) changes the job
  // record of Silvia Arce (e36, no account) with E2E_ARRASTRE's role only: he sees her title, department and manager,
  // edits only the title, and does not see the rest. With TOTP: a key that writes EC is an administrator's (D63, G4).
  // Both were added to seed.sql for this suite and are no other suite's.
  escritorCampos: { email: `escritor-campos@${E2E_EMAIL_DOMAIN}`, userId: employee(35), appRole: "employee", totp: true },
  // D18 (PR 7c): «Tema» (/admin-center/theme), which spends the reader's «api» bucket on every render and publishes the
  // demo tenant's theme. Teresa Lozano (e37) was added to seed.sql for this suite and is no other suite's account. An
  // employee with E2E_TEMA's role alone (admin.manage_theme, edit), not hr_admin and not in All Administrators: the hub
  // and ⌘K show her «Tema» only (the user's answer 5). With TOTP: an administrator-category key asks AAL2 everywhere
  // (D63, G4).
  adminTema: { email: `admin-tema@${E2E_EMAIL_DOMAIN}`, userId: employee(37), appRole: "employee", totp: true },
  // D18 (PR 7f-3): the walk over every protected page with Glass's three variants (theme-glass-routes.spec.ts), which
  // opens the pages that spend the reader's «api» bucket. Irene Valdés (e38) was added to seed.sql for this suite.
  // Since PR 7i-2 she is also the account of the walk with axe (axe-walk-*.spec.ts), the only administrator more
  // than one suite signs in with (E2E_WALK_FAMILY).
  adminVidrio: { email: `admin-vidrio@${E2E_EMAIL_DOMAIN}`, userId: employee(38), appRole: "hr_admin", totp: true, adminGroup: true },
  // D18 (PR 7g-3): the assistant of «Tema» (theme-wizard.spec.ts) and its timed run, which spend the reader's «api»
  // bucket on every render. Nicolás Bravo (e39) was added to seed.sql for this suite and is no other suite's account.
  // As Teresa Lozano: an employee with E2E_TEMA's role alone, so what is timed is what a person with that key does.
  adminAsistente: { email: `admin-asistente@${E2E_EMAIL_DOMAIN}`, userId: employee(39), appRole: "employee", totp: true },
  // D18 (PR 7h-1): «Apariencia» (display-preferences.spec.ts), which changes this account's own display preferences,
  // so no other suite sees them. Abril Fuentes (e40) was added to seed.sql for this suite and is no other suite's
  // account.
  preferencias: { email: `preferencias@${E2E_EMAIL_DOMAIN}`, userId: employee(40), appRole: "employee", totp: false },
};

/** The domain of 6c's reserved addresses: an account that signs in by employee number only. */
const RESERVED_ADDRESS_DOMAIN = "accounts.invalid";

/**
 * D66 (PR 5c): the suite each of those administrators belongs to. No other spec signs in with them, and none
 * of these suites signs in with another administrator (apps/web/__tests__/scripts/e2e-suite-admins.test.ts).
 * PR 7i-2: the walks over every protected page are the one exception, several files with one administrator (E2E_WALK_FAMILY).
 */
export const E2E_SUITE_ADMINS = {
  "admin-event-reasons.spec.ts": "adminMotivos",
  "admin-org-data.spec.ts": "adminDatosOrg",
  "admin-picklists.spec.ts": "adminPicklists",
  "a11y-lector-virtual.spec.ts": "adminLector",
  "picklist-fields.spec.ts": "adminCamposPicklist",
  "admin-job-structures.spec.ts": "adminPuestos",
  "admin-configure-objects.spec.ts": "adminConfigurar",
  "admin-workflows-stalled.spec.ts": "adminDetenidas",
  "notifications.spec.ts": "adminAvisos",
  "ec-pending-changes.spec.ts": "adminPendientes",
  "admin-company-settings.spec.ts": "adminEmpresa",
  "mfa-step.spec.ts": "adminPasoMfa",
  "password-change.spec.ts": "cambioContrasena",
  "admin-login-policy.spec.ts": "adminAcceso",
  "admin-user-accounts.spec.ts": "adminCuentas",
  "password-reset.spec.ts": "olvideContrasena",
  "admin-temporary-password.spec.ts": "adminReseteo",
  "admin-reset-link.spec.ts": "adminEnlace",
  "admin-mfa-reset.spec.ts": "adminMfa",
  "admin-theme.spec.ts": "adminTema",
  "theme-glass-routes.spec.ts": "adminVidrio",
  "theme-wizard.spec.ts": "adminAsistente",
  // PR 7i-2: the walk with axe, cut into files so a CI shard takes some of them (E2E_WALK_FAMILY).
  "axe-walk-1.spec.ts": "adminVidrio",
  "axe-walk-2.spec.ts": "adminVidrio",
  "axe-walk-3.spec.ts": "adminVidrio",
  "axe-walk-4.spec.ts": "adminVidrio",
  "axe-walk-5.spec.ts": "adminVidrio",
  "axe-walk-6.spec.ts": "adminVidrio",
  "axe-walk-preferences.spec.ts": "adminVidrio",
  "axe-walk-reduced-transparency.spec.ts": "adminVidrio",
};

/**
 * D66, PR 7i-2 (the user's instruction: the walk with axe signs in as Irene Valdés, with no new account): the one
 * administrator more than one suite has. The walks over every protected page are one suite cut into files: files run
 * one at a time (workers: 1) and each CI shard has its own stack, so none spends the «api» bucket while another does.
 * `support` are the modules that hold the pages' addresses for them; only the family's files may import one.
 */
export const E2E_WALK_FAMILY = {
  owner: "adminVidrio",
  suites: Object.keys(E2E_SUITE_ADMINS).filter((file) => E2E_SUITE_ADMINS[file] === "adminVidrio"),
  support: ["support/protected-routes.ts", "support/axe-walk.ts"],
};

/**
 * D46: what the e2e saves on demo data, so it can be found and undone. The job
 * change keeps the employee's title and department (no other screen changes)
 * and is told apart by its reason; the self-assessment goes to a skill the
 * setup adds with a seed-shaped id (not RFC 4122, like 5c000000-…), which is
 * what z.uuid() refused.
 */
export const E2E_MARK = "[e2e]";
export const E2E_DEMO = {
  // Patricia Castro (e13), QA Engineer: not in the closing screenshots.
  jobChangeEmployeeId: employee(13),
  // #127: her manager in the seed, Pedro Sánchez (e05). The job change keeps him, and the cleanup checks that her
  // open record still names him, so «Mi Equipo» lists her whatever ran before (skills-hub.spec.ts).
  jobChangeManagerId: employee(5),
  // D65 (PR 4b): «Motivo» is a picklist now; the setup adds this active event_reason value and the cleanup
  // removes it with the records that use it. D66 (PR 5c): the value is a record of the object «Motivo del
  // evento» (event_reasons), with the event JOB_CHANGE, which the job change form offers.
  reason: { code: "E2E_GUARDADO", label: `${E2E_MARK} Prueba de guardado con datos demo` },
  skill: { id: "5c000000-0000-0000-0000-00000000e2e0", code: "E2E_PRUEBA", name: "Prueba e2e de autoevaluación" },
};

/**
 * D73 (PR 127): what ec-field-carry.spec.ts's writer holds, set up before the run and removed by name after it
 * (cleanupRoles, cleanupGroups): a role with ec.manage_employees 'view' on Silvia Arce's job title, department and
 * manager and 'edit' on the title only, granted to a group of Hugo Benítez over a group of Silvia alone. Her
 * position, location and job classification he neither sees nor edits, and her personal data and pay he may not
 * write (no field of them to edit). Her record in force is the seed's: «Field Technician», reporting to Elena
 * Martínez (e01); the cleanup checks that it is again after the run.
 */
export const E2E_ARRASTRE = {
  writer: employee(35),
  subject: employee(36),
  title: "Field Technician",
  managerId: employee(1),
  role: `${E2E_MARK} Arrastre de campos`,
  writers: `${E2E_MARK} Arrastre: quien escribe`,
  subjects: `${E2E_MARK} Arrastre: a quien`,
  permissions: [
    ["view", "ec_job_information.job_title"],
    ["view", "ec_job_information.department_id"],
    ["view", "ec_job_information.manager_id"],
    ["edit", "ec_job_information.job_title"],
  ],
};

/** D73 (PR 127): E2E_ARRASTRE's role, its two groups and the grant, as postgres. */
async function seedArrastre(db) {
  const roleId = randomUUID();
  const writers = randomUUID();
  const subjects = randomUUID();
  await db.query("BEGIN");
  try {
    await db.query("INSERT INTO public.permission_roles (id, tenant_id, name, is_admin_role) VALUES ($1, $2, $3, false)", [roleId, DEMO_TENANT, E2E_ARRASTRE.role]);
    for (const [action, field] of E2E_ARRASTRE.permissions) {
      await db.query(
        "INSERT INTO public.role_permissions (tenant_id, role_id, permission_key, action, field_key) VALUES ($1, $2, 'ec.manage_employees', $3, $4)",
        [DEMO_TENANT, roleId, action, field],
      );
    }
    await db.query("INSERT INTO public.permission_groups (id, tenant_id, name) VALUES ($1, $2, $3), ($4, $2, $5)", [
      writers,
      DEMO_TENANT,
      E2E_ARRASTRE.writers,
      subjects,
      E2E_ARRASTRE.subjects,
    ]);
    await db.query("INSERT INTO public.group_members (tenant_id, group_id, user_id) VALUES ($1, $2, $3), ($1, $4, $5)", [
      DEMO_TENANT,
      writers,
      E2E_ARRASTRE.writer,
      subjects,
      E2E_ARRASTRE.subject,
    ]);
    await db.query(
      "INSERT INTO public.role_grants (tenant_id, role_id, granted_group_id, target_population, target_group_id) VALUES ($1, $2, $3, 'group', $4)",
      [DEMO_TENANT, roleId, writers, subjects],
    );
    await db.query("COMMIT");
  } catch (error) {
    await db.query("ROLLBACK").catch(() => {});
    throw error;
  }
}

/**
 * D18 (PR 7c): what admin-theme.spec.ts's administrator holds and starts from. A role with admin.manage_theme (edit)
 * alone, granted to a group of Teresa Lozano (e37) over herself, removed by name after the run (cleanupRoles,
 * cleanupGroups). The company's brand files, stored through local Storage as the upload of PR 7e will store them: a
 * logo for light mode, one for dark mode and a login background (and, since PR 7e-2a, a favicon), solid PNGs made at setup. A draft of Clean without the
 * login brand names them; the suite saves and publishes it from «Tema», and a draft copies its files (theme-admin.ts).
 * cleanupTheme removes the demo tenant's versions (seed.sql has none), then these files and their objects.
 * PR 7g-3: the group also holds the assistant's administrator (e39), who starts without a theme and stores files too.
 */
export const E2E_TEMA = {
  admin: employee(37),
  assistantAdmin: employee(39),
  role: `${E2E_MARK} Tema de la empresa`,
  group: `${E2E_MARK} Tema: quien lo cambia`,
  files: [
    { column: "logo_light_file_id", purpose: "logo", width: 320, height: 80, background: "#1e3a8a" },
    { column: "logo_dark_file_id", purpose: "logo", width: 320, height: 80, background: "#bfdbfe" },
    { column: "login_background_file_id", purpose: "login_background", width: 1600, height: 900, background: "#0f766e" },
    // PR 7e-2a: the tab's icon, square and within 32 to 512 px.
    { column: "favicon_file_id", purpose: "favicon", width: 64, height: 64, background: "#0ea5e9" },
  ],
};

/** D18 (PR 7c): E2E_TEMA's role, its group and the grant, as postgres (before the steps that set a session's claims). */
async function seedTemaRole(db) {
  const roleId = randomUUID();
  const groupId = randomUUID();
  await db.query("BEGIN");
  try {
    await db.query("INSERT INTO public.permission_roles (id, tenant_id, name, is_admin_role) VALUES ($1, $2, $3, false)", [roleId, DEMO_TENANT, E2E_TEMA.role]);
    await db.query(
      "INSERT INTO public.role_permissions (tenant_id, role_id, permission_key, action) VALUES ($1, $2, 'admin.manage_theme', 'edit')",
      [DEMO_TENANT, roleId],
    );
    await db.query("INSERT INTO public.permission_groups (id, tenant_id, name) VALUES ($1, $2, $3)", [groupId, DEMO_TENANT, E2E_TEMA.group]);
    for (const member of [E2E_TEMA.admin, E2E_TEMA.assistantAdmin]) {
      await db.query("INSERT INTO public.group_members (tenant_id, group_id, user_id) VALUES ($1, $2, $3)", [DEMO_TENANT, groupId, member]);
    }
    await db.query(
      "INSERT INTO public.role_grants (tenant_id, role_id, granted_group_id, target_population) VALUES ($1, $2, $3, 'self')",
      [DEMO_TENANT, roleId, groupId],
    );
    await db.query("COMMIT");
  } catch (error) {
    await db.query("ROLLBACK").catch(() => {});
    throw error;
  }
}

/**
 * D18 (PR 7c): E2E_TEMA's files and the draft that names them. The objects go to local Storage first, as storeObject
 * does; the rows go in one transaction with the administrator's claims, which stored_files' guard stamps as their
 * creator. Storage comes from STORAGE_S3_* (scripts/e2e.sh), local stack only; @scaliahr/storage must be built.
 */
async function seedTemaBrand(db, adminAuthId) {
  const { localObjectStore, sha256 } = await import("./lib/local-storage.mjs");
  const { FILE_TYPES, objectKey } = await import("@scaliahr/storage");
  const { default: sharp } = await import("sharp");
  const store = localObjectStore();
  const files = [];
  try {
    for (const spec of E2E_TEMA.files) {
      const bytes = await sharp({ create: { width: spec.width, height: spec.height, channels: 4, background: spec.background } }).png().toBuffer();
      const id = randomUUID();
      const key = objectKey({ tenantId: DEMO_TENANT, purpose: spec.purpose, fileId: id, extension: "png" });
      await store.put(key, bytes, FILE_TYPES.png);
      files.push({ ...spec, id, key, bytes });
    }
    await db.query("BEGIN");
    try {
      await db.query("SELECT set_config('request.jwt.claims', $1, true)", [
        JSON.stringify({ sub: adminAuthId, tenant_id: DEMO_TENANT, role: "authenticated" }),
      ]);
      for (const file of files) {
        await db.query(
          `INSERT INTO public.stored_files (id, tenant_id, purpose, content_type, byte_size, width, height, sha256)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
          [file.id, DEMO_TENANT, file.purpose, FILE_TYPES.png, file.bytes.byteLength, file.width, file.height, sha256(file.bytes)],
        );
      }
      const column = (name) => files.find((file) => file.column === name).id;
      await db.query(
        `INSERT INTO public.theme_versions (tenant_id, preset_id, login_brand, logo_light_file_id, logo_dark_file_id, login_background_file_id, favicon_file_id)
         VALUES ($1, 'clean', false, $2, $3, $4, $5)`,
        [DEMO_TENANT, column("logo_light_file_id"), column("logo_dark_file_id"), column("login_background_file_id"), column("favicon_file_id")],
      );
      await db.query("COMMIT");
    } catch (error) {
      await db.query("ROLLBACK").catch(() => {});
      throw error;
    }
  } catch (error) {
    // No row names them: the objects go now, or the worker's sweep would find them later.
    for (const file of files) {
      await store.delete(file.key).catch((cause) => console.error(`seed: object ${file.key} not deleted:`, cause));
    }
    throw error;
  }
  return files.length;
}

/**
 * D18 (PR 7c): the demo tenant goes back to Clean, as in seed.sql: its theme versions (the suite's draft and every one
 * it published, restored or retired), then the brand files E2E_TEMA's two administrators stored, and their objects. As
 * postgres, which no policy and no guard of a delete holds back. Their audit entries stay, as every audit entry does.
 */
async function cleanupTheme(db) {
  // The versions first: their foreign keys name the files.
  const { rowCount: versions } = await db.query("DELETE FROM public.theme_versions WHERE tenant_id = $1", [DEMO_TENANT]);
  const { rows } = await db.query("SELECT id, key FROM public.stored_files WHERE tenant_id = $1 AND created_by = ANY($2::uuid[])", [
    DEMO_TENANT,
    [E2E_TEMA.admin, E2E_TEMA.assistantAdmin],
  ]);
  const gone = [];
  const failed = [];
  if (rows.length > 0) {
    const { localObjectStore } = await import("./lib/local-storage.mjs");
    const store = localObjectStore();
    for (const row of rows) {
      try {
        await store.delete(row.key);
        gone.push(row.id);
      } catch (cause) {
        failed.push(row.key);
        console.error(`cleanup: object ${row.key} not deleted:`, cause);
      }
    }
  }
  // Only the rows whose objects went: a row left behind is found again by the next run's cleanup, with its object.
  if (gone.length > 0) {
    await db.query("DELETE FROM public.stored_files WHERE tenant_id = $1 AND id = ANY($2::uuid[])", [DEMO_TENANT, gone]);
  }
  if (failed.length > 0) throw new Error(`cleanup left ${failed.length} brand object(s) behind; their rows stay for the next run`);
  return { themeVersions: versions, brandFiles: gone.length };
}

/**
 * D59 (PR 3): the workflow the inbox e2e acts on. No change flow starts a
 * workflow yet (the first one brings its screen), so the setup starts the
 * requests the way that flow will: workflow_start() with the initiator's
 * claims. One step, Laura Díaz (e06). The employee account starts four
 * requests, each about a different person: A is approved, B sent back,
 * resubmitted, delegated and rejected, C cancelled, and D stays pending for
 * the screenshots. PR 5 (⌘K) adds E, approved from the palette, and F,
 * delegated in the inbox while the palette still offers it to Laura: six in
 * all, started again on every run.
 */
export const E2E_INBOX = {
  code: "e2e-revision",
  name: `${E2E_MARK} Revisión de prueba`,
  objectType: "e2e_revision",
  approver: employee(6),
  subjects: { a: employee(11), b: employee(15), c: employee(16), d: employee(14), e: employee(17), f: employee(19) },
};

/**
 * D59 (PR 6b): what waits on the manager's approval on the Home, grouped by
 * request type. Two workflows, one step each, Pedro Sánchez (e05): one of
 * `ec_job_information`, a type the registry names («Cambios de puesto»), and
 * one of a type it does not know, which the card names by its workflow. The
 * employee account starts seven requests (four and three), each in its own
 * transaction and each reaching him an hour after the one before, so the
 * order of the groups and of their requests (the one waiting longest first)
 * is fixed. Their subjects are nobody the inbox and ⌘K e2e look for.
 */
export const E2E_HOME = {
  approver: employee(5),
  workflows: [
    { code: "e2e-home-puesto", name: `${E2E_MARK} Cambio de puesto`, objectType: "ec_job_information" },
    { code: "e2e-home-ausencia", name: `${E2E_MARK} Solicitud de ausencia`, objectType: "e2e_time_off" },
  ],
  // [workflow index, subject], the oldest first.
  requests: [
    [0, employee(1)],
    [1, employee(2)],
    [0, employee(3)],
    [1, employee(9)],
    [0, employee(10)],
    [1, employee(12)],
    [0, employee(18)],
  ],
};

/**
 * Phase 10 closing check (the user's decision of 2026-12-04): what the virtual
 * screen reader e2e (a11y-lector-virtual.spec.ts) approves and rejects, on
 * the Home's card and in the inbox, as Sofía Méndez (e08). Its counts hold
 * because it is the first e2e file (one worker, files in alphabetical order):
 * inbox.spec.ts and command-palette-inbox.spec.ts delegate requests to her
 * later in the run. Two workflows of types the registry does not know, so
 * the card names each group by its workflow, and four requests started by the
 * employee account the way E2E_HOME's are (an hour apart, the oldest first).
 * Their subjects are nobody the other e2e look for.
 */
export const E2E_LECTOR = {
  approver: employee(8),
  workflows: [
    { code: "e2e-lector", name: `${E2E_MARK} Revisión con lector`, objectType: "e2e_lector" },
    { code: "e2e-lector-ausencia", name: `${E2E_MARK} Ausencia con lector`, objectType: "e2e_lector_ausencia" },
  ],
  // [workflow index, subject], the oldest first.
  requests: [
    [0, employee(20)],
    [0, employee(21)],
    [0, employee(22)],
    [1, employee(25)],
  ],
};

/**
 * D59 (PR 7): the workflow the phase's end-to-end test (workflows-fase.spec.ts)
 * configures in Admin Center and starts requests of; the setup only removes
 * it, with its requests and notices, before and after the run.
 */
// D66 (PR 5f): a type of the closed list, since the test creates it in Admin Center; no other e2e starts requests of it.
export const E2E_FASE = { code: "e2e-fase", objectType: "ec_compensation" };

/**
 * D66 (PR 5f): the stalled request the stalled requests' e2e reassigns. Its
 * only step is José Ramírez's (e22), who has no account: the setup links him
 * for the moment workflow_start() names him and unlinks him in the same
 * transaction, so the request is left with an approver who has lost their
 * account, and nobody ever sees him with one. Andrea Silva (e21), who has no
 * account either, starts it about herself, linked the same way: the
 * administrator who reassigns it is neither its subject nor its initiator
 * (workflow_reassign refuses that), and no account's inbox changes until it
 * waits on Mónica Salazar's.
 */
export const E2E_STALLED = {
  code: "e2e-detenida",
  name: `${E2E_MARK} Solicitud detenida`,
  objectType: "e2e_detenida",
  approver: employee(22),
  subject: employee(21),
};

/**
 * D66 (PR 5g): the workflow whose critical notice the notices' texts e2e
 * (notifications.spec.ts) reads in Mailpit, once with the text the
 * administrator published and once with the platform's. The setup publishes
 * it and starts nothing; the e2e starts each request as its administrator,
 * Ricardo Flores (e14): the first about himself, the second about Alejandro
 * Méndez (e18), since a person has one open request of a workflow at a
 * time. Its only step is Elena Martínez's
 * (e01, the `avisada` account, which no other e2e uses and nobody signs in
 * with), so no other suite's inbox or Home changes; the worker sends to her
 * address in public.users.
 */
export const E2E_PLANTILLA = {
  code: "e2e-plantilla",
  name: `${E2E_MARK} Aviso con texto propio`,
  objectType: "e2e_plantilla",
  approver: employee(1),
};

/**
 * D18 (PR 7f-3): what the walk over the protected pages (theme-glass-routes.spec.ts) opens by id. A workflow
 * whose only step is the suite's own administrator's (e38), so the request's page shows her what an approver may do;
 * Hugo Benítez (e35, escritorCampos, who opens no inbox) starts its one request about himself, so nobody else's inbox
 * or Home changes. And a draft of its next version, whose page shows the editor's controls.
 */
export const E2E_VIDRIO = {
  approver: employee(38),
  workflows: [{ code: "e2e-vidrio", name: `${E2E_MARK} Recorrido con Glass`, objectType: "e2e_vidrio" }],
  requests: [[0, employee(35)]],
};

/**
 * D66 (PR 5h): the change that waits for approval (ec-pending-changes.spec.ts).
 * The setup publishes a workflow of Job Information whose only step is
 * Natalia Jiménez's (e19, the `aprobadoraCambios` account) and adds an event
 * reason of JOB_CHANGE that names it; the e2e's administrator (adminPendientes)
 * sends Isabel Torres's (e15) job change with that reason, so it waits for the
 * approval instead of being written. The cleanup removes the record an approval
 * writes, by its reason, and reopens the one it closed, as with E2E_DEMO's.
 */
export const E2E_APROBACION = {
  code: "e2e-aprobacion",
  name: `${E2E_MARK} Aprobación de cambio de puesto`,
  objectType: "ec_job_information",
  approver: employee(19),
  subject: employee(15),
  reason: { code: "E2E_APROBACION", label: `${E2E_MARK} Cambio con aprobación` },
};

/** Every workflow the e2e creates, for the cleanup. */
const E2E_WORKFLOW_CODES = [
  E2E_INBOX.code,
  ...E2E_HOME.workflows.map((w) => w.code),
  ...E2E_LECTOR.workflows.map((w) => w.code),
  E2E_FASE.code,
  E2E_STALLED.code,
  E2E_PLANTILLA.code,
  E2E_APROBACION.code,
  ...E2E_VIDRIO.workflows.map((w) => w.code),
];
const E2E_OBJECT_TYPES = [
  E2E_INBOX.objectType,
  ...E2E_HOME.workflows.map((w) => w.objectType),
  ...E2E_LECTOR.workflows.map((w) => w.objectType),
  E2E_FASE.objectType,
  E2E_STALLED.objectType,
  E2E_PLANTILLA.objectType,
  E2E_APROBACION.objectType,
  ...E2E_VIDRIO.workflows.map((w) => w.objectType),
];
/**
 * D64 (PR 3d): a type outside workflow_object_types answers «no» and its requests stand still, so the types that exist
 * for the e2e only are listed while it runs, under EC. Never the product's own three, which the migrations write.
 */
const E2E_OWN_OBJECT_TYPES = E2E_OBJECT_TYPES.filter((type) => type.startsWith("e2e_"));
async function listOwnObjectTypes(db) {
  await db.query(
    "INSERT INTO public.workflow_object_types (object_type, module) SELECT t, 'ec' FROM unnest($1::text[]) AS t ON CONFLICT (object_type) DO NOTHING",
    [E2E_OWN_OBJECT_TYPES],
  );
}

/** D64 (PR 3d): what module-off.spec.ts gives the employee of Desempeño (the demo has none): a goal, a feedback and both scores. */
export const E2E_MODULE_OFF = { goal: `${E2E_MARK} Meta con módulo`, feedback: `${E2E_MARK} Retroalimentación con módulo`, performance: 4.25, potential: 3.75 };

/**
 * D59 (PR 4): the notice the unsubscribe e2e follows. The setup writes it to
 * the outbox as already sent (the worker never picks it up) and signs its
 * link with NOTIFICATION_LINK_SECRET, as the worker does; scripts/e2e.sh
 * reads the secret from .env.docker. The token is a secret of the run: the
 * artifact scan looks for it.
 */
export const E2E_NOTICE = { id: "e2e05900-0000-4000-8000-000000000004", event: "workflow.commented", recipient: "empleada" };

/**
 * Undoes the notices e2e: its outbox row (by its fixed id), the demo tenant's
 * company defaults (the e2e owns them: the admin sets one) and the e2e
 * accounts' own choices. D66 (PR 5g): and the demo tenant's notice texts, every
 * version (the e2e owns them too: seed.sql writes none), so each run starts
 * from the platform's. Runs as postgres: the table's guard stops inserts and
 * updates, not a delete, and postgres bypasses RLS (BYPASSRLS), so FORCE ROW
 * LEVEL SECURITY does not stop it; the check below fails if any row is left. Their audit entries stay,
 * as every audit entry does.
 */
async function cleanupNotifications(db) {
  const people = Object.values(E2E_ACCOUNTS).map((a) => a.userId);
  await db.query("BEGIN");
  let removed;
  try {
    const notices = await db.query("DELETE FROM public.notification_outbox WHERE tenant_id = $1 AND id = $2", [DEMO_TENANT, E2E_NOTICE.id]);
    const preferences = await db.query(
      "DELETE FROM public.notification_preferences WHERE tenant_id = $1 AND (user_id IS NULL OR user_id = ANY($2::uuid[]))",
      [DEMO_TENANT, people],
    );
    const templates = await db.query("DELETE FROM public.notification_templates WHERE tenant_id = $1", [DEMO_TENANT]);
    await db.query("COMMIT");
    removed = { notices: notices.rowCount, preferences: preferences.rowCount, templates: templates.rowCount };
  } catch (error) {
    await db.query("ROLLBACK").catch(() => {});
    throw error;
  }
  const { rows: left } = await db.query(
    `SELECT (SELECT count(*) FROM public.notification_outbox WHERE id = $3)::int AS notices,
            (SELECT count(*) FROM public.notification_preferences
              WHERE tenant_id = $1 AND (user_id IS NULL OR user_id = ANY($2::uuid[])))::int AS preferences,
            (SELECT count(*) FROM public.notification_templates WHERE tenant_id = $1)::int AS templates`,
    [DEMO_TENANT, people, E2E_NOTICE.id],
  );
  if (left[0].notices + left[0].preferences + left[0].templates > 0) throw new Error(`the notices cleanup left rows behind: ${JSON.stringify(left[0])}`);
  return { noticeRows: removed.notices, preferenceRows: removed.preferences, templateRows: removed.templates };
}

/** D18 (PR 7h-1): undoes «Apariencia»: the e2e accounts' own display preferences. Runs as postgres, as the notices' cleanup. */
async function cleanupDisplayPreferences(db) {
  const people = Object.values(E2E_ACCOUNTS).map((a) => a.userId);
  const { rowCount } = await db.query("DELETE FROM public.user_display_preferences WHERE tenant_id = $1 AND user_id = ANY($2::uuid[])", [DEMO_TENANT, people]);
  return { displayPreferenceRows: rowCount };
}

/** Writes the e2e's sent notice and signs its unsubscribe link. */
async function seedNotice(db, env = process.env) {
  // Imported here: the package's build (scripts/e2e.sh runs it) is needed by the setup only, never by cleanup or scan.
  const { NotificationLinkSecret, signUnsubscribeToken, unsubscribeExpiry } = await import("@scaliahr/email/notification-links");
  const secret = NotificationLinkSecret.safeParse(env.NOTIFICATION_LINK_SECRET);
  if (!secret.success) throw new Error("NOTIFICATION_LINK_SECRET is missing or invalid: scripts/e2e.sh reads it from .env.docker");
  const { rows: [row] } = await db.query(
    `INSERT INTO public.notification_outbox (id, tenant_id, recipient_user_id, channel, event_type, status, processed_at)
     VALUES ($1, $2, $3, 'email', $4, 'sent', now()) RETURNING id, created_at`,
    [E2E_NOTICE.id, DEMO_TENANT, E2E_ACCOUNTS[E2E_NOTICE.recipient].userId, E2E_NOTICE.event],
  );
  const token = signUnsubscribeToken(
    { outboxId: row.id, eventType: E2E_NOTICE.event, version: 0, expiresAt: unsubscribeExpiry(row.created_at) },
    secret.data,
  );
  return { token };
}

/** D59 (PR 6): the workflow the Admin Center e2e creates, edits and publishes from the screens; it starts no request. */
export const E2E_CONFIG = { code: "e2e-config" };

/** Undoes the Admin Center e2e: every version of its workflow with its route. Runs as postgres (a DELETE: no guard stops it). */
async function cleanupWorkflowConfig(db) {
  await db.query("BEGIN");
  let removed = 0;
  try {
    const { rows } = await db.query("SELECT id FROM public.workflow_definitions WHERE tenant_id = $1 AND code = $2", [DEMO_TENANT, E2E_CONFIG.code]);
    const ids = rows.map((r) => r.id);
    removed = ids.length;
    const requests = await db.query("SELECT count(*)::int AS n FROM public.workflow_requests WHERE tenant_id = $1 AND definition_id = ANY($2::uuid[])", [DEMO_TENANT, ids]);
    if (requests.rows[0].n > 0) throw new Error("the Admin Center e2e workflow has requests: it never starts one");
    await db.query(
      "DELETE FROM public.workflow_step_participants WHERE tenant_id = $1 AND step_id IN (SELECT id FROM public.workflow_steps WHERE definition_id = ANY($2::uuid[]))",
      [DEMO_TENANT, ids],
    );
    await db.query("DELETE FROM public.workflow_steps WHERE tenant_id = $1 AND definition_id = ANY($2::uuid[])", [DEMO_TENANT, ids]);
    await db.query("DELETE FROM public.workflow_definitions WHERE tenant_id = $1 AND id = ANY($2::uuid[])", [DEMO_TENANT, ids]);
    await db.query("COMMIT");
  } catch (error) {
    await db.query("ROLLBACK").catch(() => {});
    throw error;
  }
  const { rows: left } = await db.query("SELECT count(*)::int AS n FROM public.workflow_definitions WHERE tenant_id = $1 AND code = $2", [DEMO_TENANT, E2E_CONFIG.code]);
  if (left[0].n > 0) throw new Error(`the Admin Center workflow cleanup left ${left[0].n} definition(s) behind`);
  return { configWorkflows: removed };
}

/**
 * D63 (PR 2a): the roles «Gestionar roles» e2e creates, copies and edits, all
 * named with E2E_MARK (a copy keeps it inside its name), with their permissions and grants. Runs as postgres:
 * the platform is exempt from the RBP safeguards, and no workflow uses them.
 * Their audit entries stay, as every audit entry does.
 */
async function cleanupRoles(db) {
  await db.query("BEGIN");
  let removed = 0;
  try {
    const { rows } = await db.query("SELECT id FROM public.permission_roles WHERE tenant_id = $1 AND name LIKE $2", [DEMO_TENANT, `%${E2E_MARK}%`]);
    const ids = rows.map((r) => r.id);
    removed = ids.length;
    await db.query("DELETE FROM public.role_grants WHERE tenant_id = $1 AND role_id = ANY($2::uuid[])", [DEMO_TENANT, ids]);
    await db.query("DELETE FROM public.role_permissions WHERE tenant_id = $1 AND role_id = ANY($2::uuid[])", [DEMO_TENANT, ids]);
    await db.query("DELETE FROM public.permission_roles WHERE tenant_id = $1 AND id = ANY($2::uuid[])", [DEMO_TENANT, ids]);
    await db.query("COMMIT");
  } catch (error) {
    await db.query("ROLLBACK").catch(() => {});
    throw error;
  }
  const { rows: left } = await db.query("SELECT count(*)::int AS n FROM public.permission_roles WHERE tenant_id = $1 AND name LIKE $2", [DEMO_TENANT, `%${E2E_MARK}%`]);
  if (left[0].n > 0) throw new Error(`the roles cleanup left ${left[0].n} role(s) behind`);
  return { roles: removed };
}

/**
 * D63 (PR 2b): the groups «Gestionar grupos» e2e creates, copies and edits,
 * all named with E2E_MARK, with their members, criteria and any grant to or
 * over them. Runs as postgres, exempt from the RBP safeguards. Their audit
 * entries stay, as every audit entry does.
 */
async function cleanupGroups(db) {
  await db.query("BEGIN");
  let removed = 0;
  try {
    const { rows } = await db.query("SELECT id FROM public.permission_groups WHERE tenant_id = $1 AND name LIKE $2", [DEMO_TENANT, `%${E2E_MARK}%`]);
    const ids = rows.map((r) => r.id);
    removed = ids.length;
    await db.query(
      "DELETE FROM public.role_grants WHERE tenant_id = $1 AND (granted_group_id = ANY($2::uuid[]) OR target_group_id = ANY($2::uuid[]))",
      [DEMO_TENANT, ids],
    );
    await db.query("DELETE FROM public.group_members WHERE tenant_id = $1 AND group_id = ANY($2::uuid[])", [DEMO_TENANT, ids]);
    await db.query("DELETE FROM public.permission_group_criteria WHERE tenant_id = $1 AND group_id = ANY($2::uuid[])", [DEMO_TENANT, ids]);
    await db.query("DELETE FROM public.permission_groups WHERE tenant_id = $1 AND id = ANY($2::uuid[])", [DEMO_TENANT, ids]);
    await db.query("COMMIT");
  } catch (error) {
    await db.query("ROLLBACK").catch(() => {});
    throw error;
  }
  const { rows: left } = await db.query("SELECT count(*)::int AS n FROM public.permission_groups WHERE tenant_id = $1 AND name LIKE $2", [DEMO_TENANT, `%${E2E_MARK}%`]);
  if (left[0].n > 0) throw new Error(`the groups cleanup left ${left[0].n} group(s) behind`);
  return { groups: removed };
}

/**
 * D65 (PR 4a): what the Picklist Center e2e creates: the values it adds to
 * test_country (codes «E2E-…») and the customer picklists it creates (codes
 * «e2e_…»), with their labels (they cascade). Nothing in the product deletes
 * them; the harness does, so repeated local runs do not pile them up in the
 * list the virtual reader walks. Runs as postgres. Their audit entries stay,
 * as every audit entry does.
 */
async function cleanupPicklists(db) {
  await db.query("BEGIN");
  let removed = 0;
  try {
    await db.query(
      "DELETE FROM public.picklist_values WHERE tenant_id = $1 AND external_code LIKE 'E2E-%' AND picklist_id = (SELECT id FROM public.picklists WHERE tenant_id = $1 AND code = 'test_country')",
      [DEMO_TENANT],
    );
    removed = (await db.query("DELETE FROM public.picklists WHERE tenant_id = $1 AND code LIKE 'e2e\\_%'", [DEMO_TENANT])).rowCount;
    await db.query("COMMIT");
  } catch (error) {
    await db.query("ROLLBACK").catch(() => {});
    throw error;
  }
  const { rows: left } = await db.query(
    "SELECT (SELECT count(*) FROM public.picklists WHERE tenant_id = $1 AND code LIKE 'e2e\\_%') + (SELECT count(*) FROM public.picklist_values v JOIN public.picklists p ON p.tenant_id = v.tenant_id AND p.id = v.picklist_id WHERE v.tenant_id = $1 AND p.code = 'test_country' AND v.external_code LIKE 'E2E-%') AS n",
    [DEMO_TENANT],
  );
  if (Number(left[0].n) > 0) throw new Error(`the picklists cleanup left ${left[0].n} row(s) behind`);
  return { picklists: removed };
}

/**
 * D66 (PR 5b): what the «Gestionar datos» e2e creates in the demo tenant:
 * a department «E2E-…» and, from its CSV, a parent «CSV-P-…» with its child
 * «CSV-H-…», with their labels (they cascade). PR 5c: an event reason
 * «E2E-…», with its labels. PR 5d: a job family, role and classification
 * «E2E-…» and, from the classifications' CSV, «CSV-J-…», classifications
 * first (each names its role, each role its family). Nothing in the product
 * deletes a record (D46); the harness does, children first, so repeated
 * local runs do not pile them up in the list the virtual reader walks. Runs
 * as postgres. Their audit entries stay, as every audit entry does.
 */
async function cleanupOrgData(db) {
  const e2e = "tenant_id = $1 AND (code LIKE 'E2E-%' OR code LIKE 'CSV-H-%' OR code LIKE 'CSV-P-%')";
  await db.query("BEGIN");
  let removed = 0;
  try {
    removed += (await db.query("DELETE FROM public.departments WHERE tenant_id = $1 AND (code LIKE 'E2E-%' OR code LIKE 'CSV-H-%')", [DEMO_TENANT])).rowCount;
    removed += (await db.query("DELETE FROM public.departments WHERE tenant_id = $1 AND code LIKE 'CSV-P-%'", [DEMO_TENANT])).rowCount;
    removed += (await db.query("DELETE FROM public.event_reasons WHERE tenant_id = $1 AND code LIKE 'E2E-%'", [DEMO_TENANT])).rowCount;
    removed += (await db.query("DELETE FROM public.job_classifications WHERE tenant_id = $1 AND (job_code LIKE 'E2E-%' OR job_code LIKE 'CSV-J-%')", [DEMO_TENANT])).rowCount;
    removed += (await db.query("DELETE FROM public.job_roles WHERE tenant_id = $1 AND role_code LIKE 'E2E-%'", [DEMO_TENANT])).rowCount;
    removed += (await db.query("DELETE FROM public.job_families WHERE tenant_id = $1 AND family_code LIKE 'E2E-%'", [DEMO_TENANT])).rowCount;
    await db.query("COMMIT");
  } catch (error) {
    await db.query("ROLLBACK").catch(() => {});
    throw error;
  }
  const { rows: left } = await db.query(
    `SELECT (SELECT count(*) FROM public.departments WHERE ${e2e})::int + (SELECT count(*) FROM public.event_reasons WHERE tenant_id = $1 AND code LIKE 'E2E-%')::int
          + (SELECT count(*) FROM public.job_classifications WHERE tenant_id = $1 AND (job_code LIKE 'E2E-%' OR job_code LIKE 'CSV-J-%'))::int
          + (SELECT count(*) FROM public.job_roles WHERE tenant_id = $1 AND role_code LIKE 'E2E-%')::int
          + (SELECT count(*) FROM public.job_families WHERE tenant_id = $1 AND family_code LIKE 'E2E-%')::int AS n`,
    [DEMO_TENANT],
  );
  if (left[0].n > 0) throw new Error(`the «Gestionar datos» cleanup left ${left[0].n} row(s) behind`);
  return { orgRecords: removed };
}

/**
 * D66 (PR 5e): the configuration versions «Configurar objetos» e2e creates in
 * the demo tenant (drafts, published and retired), all created by its own
 * administrator, with their fields (first: they name their version). seed.sql
 * publishes none, so the platform's rules apply again, also after a run that
 * stopped with «Municipio» required. Nothing in the product deletes a version;
 * the harness does. Runs as postgres. Their audit entries stay, as every audit
 * entry does.
 */
async function cleanupObjectConfig(db) {
  const mine = "tenant_id = $1 AND created_by = $2";
  const args = [DEMO_TENANT, E2E_ACCOUNTS.adminConfigurar.userId];
  await db.query("BEGIN");
  let removed = 0;
  try {
    await db.query(`DELETE FROM public.mdf_field_config WHERE tenant_id = $1 AND version_id IN (SELECT id FROM public.mdf_config_versions WHERE ${mine})`, args);
    removed = (await db.query(`DELETE FROM public.mdf_config_versions WHERE ${mine}`, args)).rowCount;
    await db.query("COMMIT");
  } catch (error) {
    await db.query("ROLLBACK").catch(() => {});
    throw error;
  }
  const { rows: left } = await db.query(`SELECT count(*)::int AS n FROM public.mdf_config_versions WHERE ${mine}`, args);
  if (left[0].n > 0) throw new Error(`the «Configurar objetos» cleanup left ${left[0].n} version(s) behind`);
  // The suite edits Ubicación, whose form other suites fill: no version of it may stay published, whoever published it.
  const { rows: published } = await db.query(
    "SELECT count(*)::int AS n FROM public.mdf_config_versions WHERE tenant_id = $1 AND object_code = 'location' AND status = 'published'",
    [DEMO_TENANT],
  );
  if (published[0].n > 0) throw new Error(`a published configuration of Ubicación is left in the demo tenant (${published[0].n})`);
  return { configVersions: removed };
}

/** D64 (PR 3d): module-off.spec.ts forces EC off, which the guard never lets happen, so it is put back the same way: past it. */
async function restoreEcFlag(db) {
  await db.query("BEGIN");
  try {
    await db.query("SET LOCAL session_replication_role = replica");
    await db.query("UPDATE public.tenants SET is_ec_active = true WHERE id = $1 AND NOT is_ec_active", [DEMO_TENANT]);
    await db.query("COMMIT");
  } catch (error) {
    await db.query("ROLLBACK").catch(() => {});
    throw error;
  }
}

/** D64 (PR 3d): E2E_MODULE_OFF's goal, feedback and scores; seed.sql gives the employee no score. */
async function cleanupModuleOff(db) {
  await db.query("DELETE FROM public.performance_goals WHERE tenant_id = $1 AND title = $2", [DEMO_TENANT, E2E_MODULE_OFF.goal]);
  await db.query("DELETE FROM public.continuous_feedbacks WHERE tenant_id = $1 AND content = $2", [DEMO_TENANT, E2E_MODULE_OFF.feedback]);
  await db.query(
    "UPDATE public.users SET performance_score = NULL, potential_score = NULL WHERE tenant_id = $1 AND id = $2 AND performance_score = $3 AND potential_score = $4",
    [DEMO_TENANT, E2E_ACCOUNTS.empleada.userId, E2E_MODULE_OFF.performance, E2E_MODULE_OFF.potential],
  );
}

/**
 * D64 (PR 3b): «Módulos activos» e2e turns a licensed module off and on again.
 * Every module seed.sql licenses for the demo tenant is on, so a run that
 * stopped half way is undone by switching each licensed module back on. Runs
 * as postgres: the guard still checks the license and the dependencies. Its
 * audit entries stay, as every audit entry does.
 * D18 (PR 7f-3): the walk with Glass, and since PR 7i-2 the walk with axe,
 * licenses «Aprendizaje» while it measures its page and takes the license back; a run that stopped half way is undone
 * here, before the rest.
 */
async function cleanupModules(db) {
  await restoreEcFlag(db);
  await cleanupModuleOff(db);
  await db.query("UPDATE public.tenant_modules SET licensed = false WHERE tenant_id = $1 AND module = 'lms' AND licensed", [DEMO_TENANT]);
  const { rowCount } = await db.query(
    "UPDATE public.tenant_modules SET enabled = true WHERE tenant_id = $1 AND licensed AND NOT enabled",
    [DEMO_TENANT],
  );
  const { rows: left } = await db.query(
    "SELECT count(*)::int AS n FROM public.tenant_modules WHERE tenant_id = $1 AND licensed AND NOT enabled",
    [DEMO_TENANT],
  );
  if (left[0].n > 0) throw new Error(`the modules cleanup left ${left[0].n} licensed module(s) off`);
  return { modules: rowCount ?? 0 };
}

/**
 * D68 (PR 6a): the company settings e2e changes the demo tenant's time zone and puts it back; a run that stopped
 * half way is undone here, to seed.sql's values. Runs as postgres: the guard still checks both values. Its audit
 * entries stay, as every audit entry does. A web process may keep the old zone for up to 60 s (D68, decision 4).
 */
export const E2E_COMPANY_SETTINGS = { timeZone: "America/Mexico_City", locale: "es" };

async function cleanupCompanySettings(db) {
  const { rowCount } = await db.query(
    `UPDATE public.system_configurations
        SET value_json = CASE key WHEN 'platform.timezone' THEN to_jsonb($2::text) ELSE to_jsonb($3::text) END
      WHERE tenant_id = $1 AND key IN ('platform.timezone', 'platform.locale')
        AND value_json IS DISTINCT FROM CASE key WHEN 'platform.timezone' THEN to_jsonb($2::text) ELSE to_jsonb($3::text) END`,
    [DEMO_TENANT, E2E_COMPANY_SETTINGS.timeZone, E2E_COMPANY_SETTINGS.locale],
  );
  const { rows } = await db.query(
    "SELECT key, value_json #>> '{}' AS value FROM public.system_configurations WHERE tenant_id = $1 AND key IN ('platform.timezone', 'platform.locale') ORDER BY key",
    [DEMO_TENANT],
  );
  const found = Object.fromEntries(rows.map((r) => [r.key, r.value]));
  if (found["platform.timezone"] !== E2E_COMPANY_SETTINGS.timeZone || found["platform.locale"] !== E2E_COMPANY_SETTINGS.locale) {
    throw new Error(`the company settings cleanup left ${JSON.stringify(found)}`);
  }
  return { companySettings: rowCount ?? 0 };
}

/**
 * D68 (PR 6b-2): the password change e2e raises the demo tenant's minimum length and puts it back, and changes
 * its account's password; a run that stopped half way is undone here. The minimum goes back to the backfill's 8,
 * and the e2e's people lose their security state (seed.sql gives them none), so the next run's account starts
 * with no required change and no recorded one. Runs as postgres.
 *
 * D68 (PR 6b-3): «Contraseña e inicio de sesión» also changes the symbol, the expiry and MFA for everyone, and asks
 * everyone of the demo tenant to change their password; all four settings go back to the backfill's defaults, and
 * every pending change of the demo tenant with the reason «requested» (the only one that request writes) is
 * withdrawn, on any account: seed.sql asks none.
 *
 * D68 (PR 6c): the same screen changes how people sign in (email, number or both); it goes back to the backfill's
 * email, which every other suite signs in with. That suite also clears the employee number of its own administrator
 * (adminAcceso) to see «solo número» refused; the number comes back as seed.sql has it.
 *
 * D68 (PR 6d-1): the same screen changes the lockout (attempts and minutes), and «Cuentas de usuario» lowers the
 * attempts to lock an account through the login form; both go back to the backfill's 5 and {1,5,15}. The e2e's
 * people lose their counted failures and locks too: per address in account_login_failures, and per account with
 * their security state.
 *
 * D68 (PR 6d-2): the same screen turns «¿Olvidaste tu contraseña?» off and on; it goes back to the backfill's on.
 *
 * D68 (PR 6e-2): HR's link requests of the e2e's people go, open or closed: an open one would refuse the next run's
 * request (reset.link_in_progress), and the rows name the people seed.sql links to a fresh account each run.
 *
 * D68 (PR 6e-3): the security state also holds an MFA reset's time and its pending notice; with the row gone, the
 * next run's reset and its notice start again, and no 24-hour rule carries over from one run to the next.
 */
const E2E_PASSWORD_MIN_LENGTH = 8;
const ADMIN_ACCESO_NUMBER = "EMP-015";

async function cleanupPasswordChange(db) {
  const { rowCount: policy } = await db.query(
    `UPDATE public.tenant_login_policies
        SET password_min_length = $2, password_require_symbol = false, password_max_age_days = NULL, mfa_required_for = 'admins',
            login_identifier = 'email', lockout_threshold = 5, lockout_steps_minutes = '{1,5,15}', self_service_reset_enabled = true
      WHERE tenant_id = $1
        AND (password_min_length <> $2 OR password_require_symbol OR password_max_age_days IS NOT NULL OR mfa_required_for <> 'admins'
             OR login_identifier <> 'email' OR lockout_threshold IS DISTINCT FROM 5 OR lockout_steps_minutes <> '{1,5,15}'
             OR NOT self_service_reset_enabled)`,
    [DEMO_TENANT, E2E_PASSWORD_MIN_LENGTH],
  );
  const { rowCount: failures } = await db.query(
    "DELETE FROM public.account_login_failures WHERE tenant_id = $1 AND user_id = ANY($2::uuid[])",
    [DEMO_TENANT, Object.values(E2E_ACCOUNTS).map((a) => a.userId)],
  );
  const { rowCount: links } = await db.query(
    "DELETE FROM public.account_reset_links WHERE tenant_id = $1 AND (user_id = ANY($2::uuid[]) OR requested_by = ANY($2::uuid[]))",
    [DEMO_TENANT, Object.values(E2E_ACCOUNTS).map((a) => a.userId)],
  );
  const { rowCount: states } = await db.query(
    "DELETE FROM public.account_security_states WHERE tenant_id = $1 AND user_id = ANY($2::uuid[])",
    [DEMO_TENANT, Object.values(E2E_ACCOUNTS).map((a) => a.userId)],
  );
  const { rowCount: requested } = await db.query(
    `UPDATE public.account_security_states SET must_change_password = false, must_change_reason = NULL, updated_at = now()
      WHERE tenant_id = $1 AND must_change_reason = 'requested'`,
    [DEMO_TENANT],
  );
  const { rowCount: numbers } = await db.query(
    "UPDATE public.users SET employee_id = $3 WHERE tenant_id = $1 AND id = $2 AND employee_id IS DISTINCT FROM $3",
    [DEMO_TENANT, E2E_ACCOUNTS.adminAcceso.userId, ADMIN_ACCESO_NUMBER],
  );
  return {
    passwordPolicy: policy ?? 0,
    loginFailures: failures ?? 0,
    resetLinks: links ?? 0,
    securityStates: states ?? 0,
    requestedChanges: requested ?? 0,
    employeeNumbers: numbers ?? 0,
  };
}

/**
 * Undoes the inbox and Home e2e: their requests with their log, assignments and notices, then their workflows.
 * D66 (PR 5h): first the changes E2E_APROBACION's requests carried (their key to the request has no cascade). Runs as postgres.
 */
async function cleanupInbox(db) {
  let removed = 0;
  await db.query("BEGIN");
  try {
    const { rows: definitions } = await db.query(
      "SELECT id FROM public.workflow_definitions WHERE tenant_id = $1 AND code = ANY($2::text[])",
      [DEMO_TENANT, E2E_WORKFLOW_CODES],
    );
    const ids = definitions.map((d) => d.id);
    removed = ids.length;
    const requests = "SELECT id FROM public.workflow_requests WHERE tenant_id = $1 AND definition_id = ANY($2::uuid[])";
    await db.query(`DELETE FROM public.ec_pending_changes WHERE tenant_id = $1 AND workflow_request_id IN (${requests})`, [DEMO_TENANT, ids]);
    await db.query(`DELETE FROM public.notification_outbox WHERE tenant_id = $1 AND workflow_request_id IN (${requests})`, [DEMO_TENANT, ids]);
    await db.query(`DELETE FROM public.workflow_actions WHERE tenant_id = $1 AND request_id IN (${requests})`, [DEMO_TENANT, ids]);
    await db.query(`DELETE FROM public.workflow_request_assignees WHERE tenant_id = $1 AND request_id IN (${requests})`, [DEMO_TENANT, ids]);
    await db.query("DELETE FROM public.workflow_requests WHERE tenant_id = $1 AND definition_id = ANY($2::uuid[])", [DEMO_TENANT, ids]);
    await db.query(
      "DELETE FROM public.workflow_step_participants WHERE tenant_id = $1 AND step_id IN (SELECT id FROM public.workflow_steps WHERE definition_id = ANY($2::uuid[]))",
      [DEMO_TENANT, ids],
    );
    await db.query("DELETE FROM public.workflow_steps WHERE tenant_id = $1 AND definition_id = ANY($2::uuid[])", [DEMO_TENANT, ids]);
    await db.query("DELETE FROM public.workflow_definitions WHERE tenant_id = $1 AND id = ANY($2::uuid[])", [DEMO_TENANT, ids]);
    await db.query("DELETE FROM public.workflow_object_types WHERE object_type = ANY($1::text[])", [E2E_OWN_OBJECT_TYPES]);
    await db.query("COMMIT");
  } catch (error) {
    await db.query("ROLLBACK").catch(() => {});
    throw error;
  }
  // Nothing of the e2e workflows is left: their definitions, and no request, assignment or notice of their object types.
  const { rows: left } = await db.query(
    `SELECT (SELECT count(*) FROM public.workflow_definitions WHERE tenant_id = $1 AND code = ANY($2::text[]))::int AS definitions,
            (SELECT count(*) FROM public.workflow_requests WHERE tenant_id = $1 AND object_type = ANY($3::text[]))::int AS requests,
            (SELECT count(*) FROM public.workflow_request_assignees a JOIN public.workflow_requests r ON r.id = a.request_id
              WHERE a.tenant_id = $1 AND r.object_type = ANY($3::text[]))::int AS assignees,
            (SELECT count(*) FROM public.notification_outbox o JOIN public.workflow_requests r ON r.id = o.workflow_request_id
              WHERE o.tenant_id = $1 AND r.object_type = ANY($3::text[]))::int AS notices`,
    [DEMO_TENANT, E2E_WORKFLOW_CODES, E2E_OBJECT_TYPES],
  );
  if (Object.values(left[0]).some((n) => n > 0)) throw new Error(`the inbox cleanup left rows behind: ${JSON.stringify(left[0])}`);
  return { inboxWorkflows: removed };
}

/** Publishes a definition the setup wrote as a draft; a guard or a missing row that publishes nothing fails the setup (D59, PR 7). */
async function publish(db, definitionId) {
  const { rowCount } = await db.query("UPDATE public.workflow_definitions SET status = 'published', published_at = now() WHERE id = $1", [definitionId]);
  if (rowCount !== 1) throw new Error(`publishing an e2e workflow changed ${rowCount} rows`);
}

/** Publishes the e2e workflow and starts its six requests as the employee account (its auth uid). */
async function seedInbox(db, initiatorAuthId) {
  await db.query("BEGIN");
  try {
    // A route is written while its definition is a draft, then published (D59, PR 6: the guards keep a published one fixed).
    const { rows: [definition] } = await db.query(
      `INSERT INTO public.workflow_definitions (tenant_id, code, version, name, object_type)
       VALUES ($1, $2, 1, $3, $4) RETURNING id`,
      [DEMO_TENANT, E2E_INBOX.code, E2E_INBOX.name, E2E_INBOX.objectType],
    );
    await db.query(
      "INSERT INTO public.workflow_steps (tenant_id, definition_id, position, assignee_type, user_id) VALUES ($1, $2, 10, 'person', $3)",
      [DEMO_TENANT, definition.id, E2E_INBOX.approver],
    );
    await publish(db, definition.id);
    await db.query("SELECT set_config('request.jwt.claims', $1, true)", [
      JSON.stringify({ sub: initiatorAuthId, tenant_id: DEMO_TENANT, role: "authenticated" }),
    ]);
    const requests = {};
    for (const [key, subject] of Object.entries(E2E_INBOX.subjects)) {
      const { rows: [row] } = await db.query("SELECT public.workflow_start($1, gen_random_uuid(), $2, NULL)::text AS id", [E2E_INBOX.code, subject]);
      requests[key] = row.id;
    }
    await db.query("COMMIT");
    return requests;
  } catch (error) {
    await db.query("ROLLBACK").catch(() => {});
    throw error;
  }
}

/**
 * Publishes the workflows of a set of approvals (E2E_HOME, E2E_LECTOR) in one
 * transaction and starts its requests as the employee account, each in its
 * own; each reaches the approver an hour after the one before. Returns their
 * ids, the oldest first.
 */
async function seedApprovals(db, initiatorAuthId, spec, what) {
  await db.query("BEGIN");
  try {
    for (const workflow of spec.workflows) {
      // As the inbox's: the route is written while the definition is a draft, then published (D59, PR 6: the guards keep a published one fixed).
      const { rows: [definition] } = await db.query(
        `INSERT INTO public.workflow_definitions (tenant_id, code, version, name, object_type)
         VALUES ($1, $2, 1, $3, $4) RETURNING id`,
        [DEMO_TENANT, workflow.code, workflow.name, workflow.objectType],
      );
      await db.query(
        "INSERT INTO public.workflow_steps (tenant_id, definition_id, position, assignee_type, user_id) VALUES ($1, $2, 10, 'person', $3)",
        [DEMO_TENANT, definition.id, spec.approver],
      );
      await publish(db, definition.id);
    }
    await db.query("COMMIT");
  } catch (error) {
    await db.query("ROLLBACK").catch(() => {});
    throw error;
  }
  const ids = [];
  for (const [index, [workflow, subject]] of spec.requests.entries()) {
    await db.query("BEGIN");
    try {
      await db.query("SELECT set_config('request.jwt.claims', $1, true)", [
        JSON.stringify({ sub: initiatorAuthId, tenant_id: DEMO_TENANT, role: "authenticated" }),
      ]);
      const { rows: [row] } = await db.query("SELECT public.workflow_start($1, gen_random_uuid(), $2, NULL)::text AS id", [
        spec.workflows[workflow].code,
        subject,
      ]);
      // Hours apart, the first the oldest: the card's order does not hang on the clock's resolution.
      await db.query("UPDATE public.workflow_request_assignees SET created_at = now() - make_interval(hours => $2) WHERE request_id = $1", [
        row.id,
        spec.requests.length - index,
      ]);
      await db.query("COMMIT");
      ids.push(row.id);
    } catch (error) {
      await db.query("ROLLBACK").catch(() => {});
      throw error;
    }
  }
  // D59 (PR 7): each request waits on the approver, one assignment each; the setup says so, not only the e2e.
  const { rows: [waiting] } = await db.query(
    "SELECT count(*)::int AS n FROM public.workflow_request_assignees WHERE request_id = ANY($1::uuid[]) AND user_id = $2 AND released_at IS NULL",
    [ids, spec.approver],
  );
  if (ids.length !== spec.requests.length || waiting.n !== spec.requests.length) {
    throw new Error(`the ${what} setup left ${ids.length} requests and ${waiting.n} assignments of ${spec.requests.length}`);
  }
  return ids;
}

/** D18 (PR 7f-3): E2E_VIDRIO's workflow, its request and the draft of its second version, with one step. Returns both ids. */
async function seedVidrio(db) {
  const { rows: [initiator] } = await db.query("SELECT auth_uid FROM public.users WHERE id = $1", [E2E_ACCOUNTS.escritorCampos.userId]);
  if (!initiator?.auth_uid) throw new Error("the field writer's account is not linked: the Glass walk's request needs it as its initiator");
  const [requestId] = await seedApprovals(db, initiator.auth_uid, E2E_VIDRIO, "Glass walk's");
  const [workflow] = E2E_VIDRIO.workflows;
  const { rows: [draft] } = await db.query(
    `INSERT INTO public.workflow_definitions (tenant_id, code, version, name, object_type)
     VALUES ($1, $2, 2, $3, $4) RETURNING id`,
    [DEMO_TENANT, workflow.code, workflow.name, workflow.objectType],
  );
  await db.query(
    "INSERT INTO public.workflow_steps (tenant_id, definition_id, position, assignee_type, user_id) VALUES ($1, $2, 10, 'person', $3)",
    [DEMO_TENANT, draft.id, E2E_VIDRIO.approver],
  );
  return { requestId, definitionId: draft.id };
}

/**
 * D66 (PR 5f): publishes the stalled request's workflow and starts it as its
 * subject, naming an approver who cannot act (E2E_STALLED). Returns the
 * request's id.
 */
async function seedStalled(db) {
  let id;
  await db.query("BEGIN");
  try {
    const { rows: [definition] } = await db.query(
      `INSERT INTO public.workflow_definitions (tenant_id, code, version, name, object_type)
       VALUES ($1, $2, 1, $3, $4) RETURNING id`,
      [DEMO_TENANT, E2E_STALLED.code, E2E_STALLED.name, E2E_STALLED.objectType],
    );
    await db.query(
      "INSERT INTO public.workflow_steps (tenant_id, definition_id, position, assignee_type, user_id) VALUES ($1, $2, 10, 'person', $3)",
      [DEMO_TENANT, definition.id, E2E_STALLED.approver],
    );
    await publish(db, definition.id);
    // Linked only inside this transaction: workflow_start() needs its initiator's session and names whoever can
    // act; once it commits neither has an account, and the approver cannot act.
    const { rows: linked } = await db.query(
      `UPDATE public.users SET auth_uid = gen_random_uuid()
        WHERE tenant_id = $1 AND id = ANY($2::uuid[]) AND auth_uid IS NULL RETURNING id::text, auth_uid::text`,
      [DEMO_TENANT, [E2E_STALLED.approver, E2E_STALLED.subject]],
    );
    if (linked.length !== 2) throw new Error("the stalled request's approver or subject already has an account");
    const subjectAuthId = linked.find((row) => row.id === E2E_STALLED.subject).auth_uid;
    await db.query("SELECT set_config('request.jwt.claims', $1, true)", [
      JSON.stringify({ sub: subjectAuthId, tenant_id: DEMO_TENANT, role: "authenticated" }),
    ]);
    const { rows: [row] } = await db.query("SELECT public.workflow_start($1, gen_random_uuid(), $2, NULL)::text AS id", [
      E2E_STALLED.code,
      E2E_STALLED.subject,
    ]);
    await db.query("UPDATE public.users SET auth_uid = NULL WHERE tenant_id = $1 AND id = ANY($2::uuid[])", [
      DEMO_TENANT,
      [E2E_STALLED.approver, E2E_STALLED.subject],
    ]);
    await db.query("COMMIT");
    id = row.id;
  } catch (error) {
    await db.query("ROLLBACK").catch(() => {});
    throw error;
  }
  // It waits on him alone, and he cannot act: the request is stalled.
  const { rows: [check] } = await db.query(
    `SELECT count(*)::int AS live, bool_or(public.workflow_user_can_act(a.tenant_id, a.user_id)) AS can_act
       FROM public.workflow_request_assignees a WHERE a.request_id = $1 AND a.kind = 'approver' AND a.released_at IS NULL`,
    [id],
  );
  if (check.live !== 1 || check.can_act !== false) throw new Error(`the stalled request is not stalled: ${JSON.stringify(check)}`);
  return id;
}

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const ACCOUNTS_FILE = "accounts.json";
/** Secrets a test saw on screen (the enrollment page's), one per line, for `scan`. */
export const RUNTIME_SECRETS_FILE = "runtime-secrets.txt";

/**
 * E2E_PRIVATE_DIR must exist, be private and sit outside the repository.
 * @param {Record<string, string | undefined>} [env]
 */
export function privateDir(env = process.env) {
  const dir = env.E2E_PRIVATE_DIR;
  if (!dir) throw new Error("E2E_PRIVATE_DIR is not set");
  const resolved = path.resolve(dir);
  const fromRepo = path.relative(REPO_ROOT, resolved);
  if (!fromRepo.startsWith("..") && !path.isAbsolute(fromRepo)) {
    throw new Error("E2E_PRIVATE_DIR must be outside the repository");
  }
  mkdirSync(resolved, { recursive: true, mode: 0o700 });
  chmodSync(resolved, 0o700);
  return resolved;
}

/**
 * D46: undoes what the e2e saved on demo data. The job changes marked with
 * E2E_MARK go, and the record each one closed is current again (the effective
 * dating closes it with end_date = the new record's start_date). PR B of PR
 * 127: a change can sit in the middle of the history, so that record ends
 * again where the next record left starts, and is open only when none is
 * left after it. The e2e skill
 * goes with its assessments. D66 (PR 5h): the record an approval of
 * E2E_APROBACION wrote goes the same way, by its reason, and that reason with
 * it (before cleanupInbox removes the workflow it names). Runs as postgres,
 * like the rest of the cleanup.
 */
async function cleanupDemoWrites(db) {
  const reasonCodes = [E2E_DEMO.reason.code, E2E_APROBACION.reason.code];
  await db.query("BEGIN");
  try {
    const { rows: jobs } = await db.query(
      `DELETE FROM public.ec_job_information WHERE tenant_id = $1 AND (event_reason = ANY($3::text[]) OR event_reason LIKE $2)
       RETURNING user_id, start_date::text AS start_date`,
      [DEMO_TENANT, `${E2E_MARK}%`, reasonCodes],
    );
    const byUser = new Map();
    for (const job of jobs) byUser.set(job.user_id, [...(byUser.get(job.user_id) ?? []), job.start_date]);
    for (const [userId, starts] of byUser) {
      await db.query(
        `UPDATE public.ec_job_information j
         SET end_date = (SELECT min(n.start_date) FROM public.ec_job_information n
                         WHERE n.tenant_id = j.tenant_id AND n.user_id = j.user_id AND n.start_date > j.start_date)
         WHERE j.tenant_id = $1 AND j.user_id = $2 AND j.end_date = ANY($3::date[])`,
        [DEMO_TENANT, userId, starts],
      );
    }
    // D66 (PR 5c): the pay changes the reasons' e2e saves with its reason «E2E-…», undone the same way.
    const { rows: pays } = await db.query(
      `DELETE FROM public.ec_compensation WHERE tenant_id = $1 AND event_reason LIKE 'E2E-%'
       RETURNING user_id, start_date::text AS start_date`,
      [DEMO_TENANT],
    );
    const payByUser = new Map();
    for (const pay of pays) payByUser.set(pay.user_id, [...(payByUser.get(pay.user_id) ?? []), pay.start_date]);
    for (const [userId, starts] of payByUser) {
      await db.query(
        `UPDATE public.ec_compensation SET end_date = NULL
         WHERE id = (SELECT id FROM public.ec_compensation
                     WHERE tenant_id = $1 AND user_id = $2 AND end_date = ANY($3::date[])
                     ORDER BY start_date DESC LIMIT 1)
           AND NOT EXISTS (SELECT 1 FROM public.ec_compensation
                           WHERE tenant_id = $1 AND user_id = $2 AND end_date IS NULL)`,
        [DEMO_TENANT, userId, starts],
      );
    }
    const skills = await db.query("DELETE FROM public.employee_skills WHERE tenant_id = $1 AND skill_id = $2", [DEMO_TENANT, E2E_DEMO.skill.id]);
    await db.query("DELETE FROM public.skill_ontology WHERE tenant_id = $1 AND id = $2", [DEMO_TENANT, E2E_DEMO.skill.id]);
    const reasonRecord = "SELECT r.id FROM public.event_reasons r WHERE r.tenant_id = $1 AND r.code = ANY($2::text[])";
    await db.query(`DELETE FROM public.event_reason_labels WHERE tenant_id = $1 AND record_id IN (${reasonRecord})`, [DEMO_TENANT, reasonCodes]);
    await db.query(`DELETE FROM public.event_reasons WHERE tenant_id = $1 AND id IN (${reasonRecord})`, [DEMO_TENANT, reasonCodes]);
    await db.query("COMMIT");
    const { rows: left } = await db.query(
      `SELECT (SELECT count(*) FROM public.ec_job_information WHERE tenant_id = $1 AND (event_reason = ANY($5::text[]) OR event_reason LIKE $2))::int AS jobs,
              (SELECT count(*) FROM public.skill_ontology WHERE id = $3)::int AS skills,
              (SELECT count(*) FROM public.ec_job_information j WHERE j.tenant_id = $1 AND j.user_id = $4 AND j.end_date IS NULL)::int AS current,
              (SELECT count(*) FROM public.ec_job_information j
                WHERE j.tenant_id = $1 AND j.user_id = $4 AND j.end_date IS NULL AND j.manager_id = $7)::int AS "currentWithManager",
              (SELECT count(*) FROM public.ec_job_information j WHERE j.tenant_id = $1 AND j.user_id = $8 AND j.end_date IS NULL)::int AS "currentPending",
              (SELECT count(*) FROM public.ec_job_information j
                WHERE j.tenant_id = $1 AND j.user_id = $9 AND j.end_date IS NULL AND j.job_title = $10 AND j.manager_id = $11)::int AS "currentCarry",
              (SELECT count(*) FROM public.event_reasons WHERE tenant_id = $1 AND code = ANY($5::text[]))::int AS reasons,
              (SELECT count(*) FROM public.ec_compensation WHERE tenant_id = $1 AND event_reason LIKE 'E2E-%')::int AS pays,
              (SELECT count(*) FROM (SELECT DISTINCT c.user_id FROM public.ec_compensation c WHERE c.tenant_id = $1 AND c.user_id = ANY($6::uuid[])) u
                WHERE NOT EXISTS (SELECT 1 FROM public.ec_compensation c WHERE c.tenant_id = $1 AND c.user_id = u.user_id AND c.end_date IS NULL))::int AS paysOpen`,
      [
        DEMO_TENANT,
        `${E2E_MARK}%`,
        E2E_DEMO.skill.id,
        E2E_DEMO.jobChangeEmployeeId,
        reasonCodes,
        [...payByUser.keys()],
        E2E_DEMO.jobChangeManagerId,
        E2E_APROBACION.subject,
        E2E_ARRASTRE.subject,
        E2E_ARRASTRE.title,
        E2E_ARRASTRE.managerId,
      ],
    );
    if (
      left[0].jobs + left[0].skills + left[0].reasons + left[0].pays + left[0].paysopen > 0 ||
      left[0].current !== 1 ||
      left[0].currentWithManager !== 1 ||
      left[0].currentPending !== 1 ||
      left[0].currentCarry !== 1
    ) {
      throw new Error(`demo-data cleanup left the data changed: ${JSON.stringify(left[0])}`);
    }
    return { jobChanges: jobs.length, payChanges: pays.length, assessments: skills.rowCount };
  } catch (error) {
    await db.query("ROLLBACK").catch(() => {});
    throw error;
  }
}

/**
 * D59 (PR 7): the person with a long address that table.spec.ts adds for one
 * test and removes after it; here in case a run died in that test.
 */
export const E2E_LONG_EMAIL_PERSON = "e2e07680-0000-4000-8000-000000000768";

/**
 * D63 (G4): the seed's All Administrators group (Owner and HR Administrator,
 * population all), and the id of the membership the setup gives the accounts
 * marked adminGroup, so the cleanup removes exactly that row.
 */
const ADMIN_GROUP = "cc100000-0000-0000-0000-000000000001";
const adminMembershipId = (userId) => `e2e0ad00-0000-4000-8000-${userId.slice(-12)}`;

async function cleanupAdminMemberships(db) {
  const ids = Object.values(E2E_ACCOUNTS).filter((a) => a.adminGroup).map((a) => adminMembershipId(a.userId));
  const removed = (await db.query("DELETE FROM public.group_members WHERE id = ANY($1::uuid[])", [ids])).rowCount;
  const { rows: left } = await db.query("SELECT count(*)::int AS n FROM public.group_members WHERE id = ANY($1::uuid[])", [ids]);
  if (left[0].n > 0) throw new Error(`the admin memberships cleanup left ${left[0].n} rows behind`);
  return { adminMemberships: removed };
}

async function cleanupLongEmailPerson(db) {
  await db.query("BEGIN");
  let removed;
  try {
    await db.query("DELETE FROM public.group_members WHERE tenant_id = $1 AND user_id = $2", [DEMO_TENANT, E2E_LONG_EMAIL_PERSON]);
    removed = (await db.query("DELETE FROM public.users WHERE tenant_id = $1 AND id = $2", [DEMO_TENANT, E2E_LONG_EMAIL_PERSON])).rowCount;
    await db.query("COMMIT");
  } catch (error) {
    await db.query("ROLLBACK").catch(() => {});
    throw error;
  }
  const { rows: left } = await db.query("SELECT count(*)::int AS n FROM public.users WHERE id = $1", [E2E_LONG_EMAIL_PERSON]);
  if (left[0].n > 0) throw new Error("the long-address person was left behind");
  return { longEmailPerson: removed };
}

async function cleanup(db) {
  let themeFailure = null;
  const demo = {
    ...(await cleanupDemoWrites(db)),
    ...(await cleanupLongEmailPerson(db)),
    ...(await cleanupAdminMemberships(db)),
    ...(await cleanupInbox(db)),
    ...(await cleanupWorkflowConfig(db)),
    ...(await cleanupNotifications(db)),
    ...(await cleanupDisplayPreferences(db)),
    ...(await cleanupRoles(db)),
    ...(await cleanupGroups(db)),
    ...(await cleanupModules(db)),
    ...(await cleanupCompanySettings(db)),
    ...(await cleanupPasswordChange(db)),
    ...(await cleanupPicklists(db)),
    ...(await cleanupOrgData(db)),
    ...(await cleanupObjectConfig(db)),
    // Last of the tenant's: it talks to Storage too. A failure there is thrown once the accounts below are gone.
    ...(await cleanupTheme(db).catch((error) => {
      themeFailure = error;
      return {};
    })),
  };
  // D68 (PR 6e-1): the accounts of the e2e's domain, and the reserved address of an e2e employee (its own random one).
  const reserved = Object.values(E2E_ACCOUNTS).filter((a) => a.reservedAddress).map((a) => a.userId);
  const { rows } = await db.query(
    `SELECT id FROM auth.users WHERE email LIKE $1
     UNION
     SELECT au.id FROM auth.users au JOIN public.users u ON u.auth_uid = au.id
      WHERE u.tenant_id = $3 AND u.id = ANY($4::uuid[]) AND au.email LIKE $2`,
    [`%@${E2E_EMAIL_DOMAIN}`, `%@${RESERVED_ADDRESS_DOMAIN}`, DEMO_TENANT, reserved],
  );
  const ids = rows.map((r) => r.id);
  if (ids.length === 0) {
    if (themeFailure) throw themeFailure;
    return { accounts: 0, factors: 0, ...demo };
  }
  const { rows: factors } = await db.query("SELECT count(*)::int AS n FROM auth.mfa_factors WHERE user_id = ANY($1::uuid[])", [ids]);
  await db.query("BEGIN");
  try {
    // The employees go back to having no account, as in seed.sql.
    await db.query("UPDATE public.users SET auth_uid = NULL WHERE auth_uid = ANY($1::uuid[])", [ids]);
    // Memberships, settings, identities, sessions, refresh tokens and MFA factors cascade.
    await db.query("DELETE FROM auth.users WHERE id = ANY($1::uuid[])", [ids]);
    await db.query("COMMIT");
  } catch (error) {
    await db.query("ROLLBACK");
    throw error;
  }
  const { rows: left } = await db.query(
    `SELECT (SELECT count(*) FROM auth.users WHERE id = ANY($1::uuid[]))::int AS users,
            (SELECT count(*) FROM auth.mfa_factors WHERE user_id = ANY($1::uuid[]))::int AS factors,
            (SELECT count(*) FROM auth.sessions WHERE user_id = ANY($1::uuid[]))::int AS sessions,
            (SELECT count(*) FROM public.user_tenant_memberships WHERE user_id = ANY($1::uuid[]))::int AS memberships`,
    [ids],
  );
  const remaining = left[0];
  if (remaining.users + remaining.factors + remaining.sessions + remaining.memberships > 0) {
    throw new Error(`cleanup left rows behind: ${JSON.stringify(remaining)}`);
  }
  if (themeFailure) throw themeFailure;
  return { accounts: ids.length, factors: factors[0].n, ...demo };
}

async function auth(supabaseUrl, apiKey, route, { method = "POST", token, body } = {}) {
  const res = await fetch(`${supabaseUrl}/auth/v1${route}`, {
    method,
    headers: { apikey: apiKey, Authorization: `Bearer ${token ?? apiKey}`, "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  // Only the status: the body of some of these calls holds tokens or the TOTP secret.
  if (!res.ok) throw new Error(`auth ${method} ${route.split("?")[0]} failed: ${res.status}`);
  return text ? JSON.parse(text) : {};
}

/** Enrolls and verifies a TOTP factor for the account; returns its secret. */
async function enrollTotp(supabaseUrl, anonKey, email, password) {
  const session = await auth(supabaseUrl, anonKey, "/token?grant_type=password", { body: { email, password } });
  const factor = await auth(supabaseUrl, anonKey, "/factors", {
    token: session.access_token,
    body: { factor_type: "totp", friendly_name: "e2e" },
  });
  const secret = factor.totp.secret;
  const challenge = await auth(supabaseUrl, anonKey, `/factors/${factor.id}/challenge`, { token: session.access_token, body: {} });
  const verified = await auth(supabaseUrl, anonKey, `/factors/${factor.id}/verify`, {
    token: session.access_token,
    body: { challenge_id: challenge.id, code: generateSync({ secret }) },
  });
  // The setup's own session ends here; the browser signs in on its own.
  await auth(supabaseUrl, anonKey, "/logout?scope=local", { token: verified.access_token, body: {} });
  return { secret };
}

async function setup([dbUrl, supabaseUrl, serviceKey, anonKey]) {
  if (!anonKey) throw new Error("usage: e2e-accounts.mjs setup <db-url> <supabase-url> <service-role-key> <anon-key>");
  const dir = privateDir();
  const db = new pg.Client({ connectionString: assertLocalStack(dbUrl, supabaseUrl) });
  await db.connect();
  try {
    await cleanup(db); // leftovers of a run that did not finish
    const ids = Object.values(E2E_ACCOUNTS).map((a) => a.userId);
    const { rows } = await db.query(
      "SELECT id, auth_uid FROM public.users WHERE tenant_id = $1 AND id = ANY($2::uuid[]) AND deleted_at IS NULL",
      [DEMO_TENANT, ids],
    );
    if (rows.length !== ids.length) throw new Error("the demo employees are missing: run supabase db reset (seed.sql) first");
    const taken = rows.filter((r) => r.auth_uid !== null);
    if (taken.length > 0) throw new Error(`demo employees already linked to another account: ${taken.map((r) => r.id).join(", ")}`);

    // D68 (PR 6b-1): Auth's floor asks a lowercase letter, an uppercase one and a digit; base64url alone
    // misses one of them now and then, so the prefix carries one of each.
    const password = `Pw1-${randomBytes(24).toString("base64url")}`;
    const accounts = {};
    for (const [key, spec] of Object.entries(E2E_ACCOUNTS)) {
      const email = spec.reservedAddress ? `${randomUUID()}@${RESERVED_ADDRESS_DOMAIN}` : spec.email;
      const user = await auth(supabaseUrl, serviceKey, "/admin/users", {
        body: { email, password, email_confirm: true },
      });
      await db.query("BEGIN");
      try {
        const linked = await db.query(
          "UPDATE public.users SET auth_uid = $1 WHERE id = $2 AND tenant_id = $3 AND auth_uid IS NULL",
          [user.id, spec.userId, DEMO_TENANT],
        );
        if (linked.rowCount !== 1) throw new Error(`could not link ${email}`);
        await db.query(
          "INSERT INTO public.user_tenant_memberships (user_id, tenant_id, app_role) VALUES ($1, $2, $3)",
          [user.id, DEMO_TENANT, spec.appRole],
        );
        await db.query("INSERT INTO public.user_settings (user_id, active_tenant_id) VALUES ($1, $2)", [user.id, DEMO_TENANT]);
        if (spec.adminGroup) {
          await db.query(
            "INSERT INTO public.group_members (id, tenant_id, group_id, user_id) VALUES ($1, $2, $3, $4)",
            [adminMembershipId(spec.userId), DEMO_TENANT, ADMIN_GROUP, spec.userId],
          );
        }
        await db.query("COMMIT");
      } catch (error) {
        await db.query("ROLLBACK");
        // D68 (PR 6e-1): the cleanup finds a reserved address through its employee's link only, so an account left
        // unlinked here would outlive every run: it goes now.
        if (spec.reservedAddress) await db.query("DELETE FROM auth.users WHERE id = $1", [user.id]);
        throw error;
      }
      accounts[key] = { email, userId: spec.userId };
      if (spec.totp) Object.assign(accounts[key], { totp: await enrollTotp(supabaseUrl, anonKey, email, password) });
      console.log(`e2e account ready: ${email} (${spec.appRole}${spec.adminGroup ? ", All Administrators" : ""}${spec.totp ? ", TOTP" : ""})`);
    }
    // D46: the skill the employee assesses, with a seed-shaped id.
    await db.query(
      `INSERT INTO public.skill_ontology (id, tenant_id, code, name, description, category, is_active)
       VALUES ($1, $2, $3, $4, 'Habilidad creada por el e2e; la limpieza la borra.', 'technical', true)`,
      [E2E_DEMO.skill.id, DEMO_TENANT, E2E_DEMO.skill.code, E2E_DEMO.skill.name],
    );
    // D65 (PR 4b): the event_reason value the job change chooses (active, valid from 1900), with its es-MX label.
    // D66 (PR 5c): a record of «Motivo del evento» with the event JOB_CHANGE, which the job change form offers;
    // the foundation contract's name trigger writes its es-MX label from name.
    await db.query(
      `INSERT INTO public.event_reasons (tenant_id, code, name, event, effective_start)
       VALUES ($1, $2, $3, 'JOB_CHANGE', DATE '1900-01-01')`,
      [DEMO_TENANT, E2E_DEMO.reason.code, E2E_DEMO.reason.label],
    );
    const demo = {
      jobChangeEmployeeId: E2E_DEMO.jobChangeEmployeeId,
      reason: E2E_DEMO.reason.label,
      reasonCode: E2E_DEMO.reason.code,
      skillName: E2E_DEMO.skill.name,
    };
    // D73 (PR 127): before the steps that start requests with a session's claims. Once their transactions end,
    // this connection keeps request.jwt.claims as an empty string, which the triggers of users and of the RBP tables cannot read.
    await seedArrastre(db);
    const arrastre = { subjectId: E2E_ARRASTRE.subject };
    console.log("e2e field carry ready: a role that sees three fields of a job record and edits one");
    // D18 (PR 7c): the role as well, before those steps; the brand files and the draft set the claims they need.
    await seedTemaRole(db);
    const { rows: [temaAdmin] } = await db.query("SELECT auth_uid FROM public.users WHERE id = $1", [E2E_TEMA.admin]);
    if (!temaAdmin?.auth_uid) throw new Error("the theme administrator's account is not linked: the brand files need her as their creator");
    const brandFiles = await seedTemaBrand(db, temaAdmin.auth_uid);
    console.log(`e2e theme ready: a role with admin.manage_theme alone, ${brandFiles} brand files and a draft of Clean that names them`);
    const { rows: [initiator] } = await db.query("SELECT auth_uid FROM public.users WHERE id = $1", [E2E_ACCOUNTS.empleada.userId]);
    if (!initiator?.auth_uid) throw new Error("the employee account is not linked: the inbox requests need it as their initiator");
    await listOwnObjectTypes(db);
    const inbox = await seedInbox(db, initiator.auth_uid);
    console.log(`e2e inbox ready: ${Object.keys(inbox).length} requests`);
    const home = await seedApprovals(db, initiator.auth_uid, E2E_HOME, "Home's");
    console.log(`e2e Home ready: ${home.length} requests for the manager`);
    const lector = await seedApprovals(db, initiator.auth_uid, E2E_LECTOR, "virtual reader's");
    console.log(`e2e virtual reader ready: ${lector.length} requests for the delegate`);
    const stalled = await seedStalled(db);
    console.log("e2e stalled request ready: one step nobody can approve");
    // D66 (PR 5g): the workflow only, published with its step; notifications.spec.ts starts its requests.
    await seedApprovals(db, initiator.auth_uid, { approver: E2E_PLANTILLA.approver, workflows: [E2E_PLANTILLA], requests: [] }, "notice texts'");
    console.log("e2e notice texts' workflow ready: published, no request yet");
    // D66 (PR 5h): the workflow, published with its step, then the reason that names it (its foreign key wants a
    // published version); ec-pending-changes.spec.ts sends the changes.
    await seedApprovals(db, initiator.auth_uid, { approver: E2E_APROBACION.approver, workflows: [E2E_APROBACION], requests: [] }, "pending changes'");
    await db.query(
      `INSERT INTO public.event_reasons (tenant_id, code, name, event, effective_start, workflow_code)
       VALUES ($1, $2, $3, 'JOB_CHANGE', DATE '1900-01-01', $4)`,
      [DEMO_TENANT, E2E_APROBACION.reason.code, E2E_APROBACION.reason.label, E2E_APROBACION.code],
    );
    const pending = { subjectId: E2E_APROBACION.subject, reason: E2E_APROBACION.reason.label, reasonCode: E2E_APROBACION.reason.code };
    console.log("e2e pending changes ready: a published workflow and the reason that names it");
    const vidrio = await seedVidrio(db);
    console.log("e2e Glass walk ready: a request for its administrator and a workflow's draft");
    const unsubscribe = await seedNotice(db);
    console.log("e2e notice ready: one sent email with its unsubscribe link");
    const file = path.join(dir, ACCOUNTS_FILE);
    writeFileSync(file, JSON.stringify({ password, accounts, demo, inbox, home, stalled, unsubscribe, pending, arrastre, vidrio, moduleOff: E2E_MODULE_OFF }), { mode: 0o600 });
    // The link's token is a secret of the run from the start: the scan looks for it.
    writeFileSync(path.join(dir, RUNTIME_SECRETS_FILE), `${unsubscribe.token}\n`, { mode: 0o600 });
  } finally {
    await db.end();
  }
}

/** Every secret of this run: the password, the TOTP secrets and whatever the tests registered. */
export function runSecrets(dir) {
  const file = path.join(dir, ACCOUNTS_FILE);
  if (!existsSync(file)) throw new Error("no e2e accounts in E2E_PRIVATE_DIR: the scan needs the secrets of this run");
  const { password, accounts } = JSON.parse(readFileSync(file, "utf-8"));
  const secrets = [password, ...Object.values(accounts).flatMap((a) => (a.totp ? [a.totp.secret] : []))];
  const runtime = path.join(dir, RUNTIME_SECRETS_FILE);
  if (existsSync(runtime)) secrets.push(...readFileSync(runtime, "utf-8").split("\n").map((s) => s.trim()).filter(Boolean));
  if (secrets.some((s) => typeof s !== "string" || s.length < 16)) throw new Error("an e2e secret is missing or too short to scan for");
  return [...new Set(secrets)];
}

// D72: no entry of a report is near this; a bigger one is refused, not inflated.
const MAX_ENTRY_BYTES = 256 * 1024 * 1024;

/**
 * Entries of a zip (stored or deflated, no zip64): what Playwright embeds in
 * its HTML report and, since D72, a shard's blob report. Throws on anything
 * else rather than read the wrong bytes.
 * @param {Buffer} buf the whole zip
 * @returns {{ name: string, data: Buffer }[]}
 */
export function unzipEntries(buf) {
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65_557); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error("not a zip file");
  const count = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  // D72: a zip64 archive keeps its real count and offset in another record.
  if (count === 0xffff || p === 0xffffffff) throw new Error("zip64 archive is not supported");
  const entries = [];
  for (let n = 0; n < count; n++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) throw new Error("bad zip central directory");
    const method = buf.readUInt16LE(p + 10);
    const size = buf.readUInt32LE(p + 20);
    const nameLength = buf.readUInt16LE(p + 28);
    const extraLength = buf.readUInt16LE(p + 30);
    const commentLength = buf.readUInt16LE(p + 32);
    const local = buf.readUInt32LE(p + 42);
    const name = buf.toString("utf-8", p + 46, p + 46 + nameLength);
    // D72: a zip64 entry keeps its real sizes elsewhere; fail rather than read the wrong bytes.
    if (size === 0xffffffff || local === 0xffffffff || buf.readUInt32LE(p + 24) === 0xffffffff) {
      throw new Error(`zip64 entry ${name} is not supported`);
    }
    const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
    // A stored entry past the end would come back short, and only part of it scanned.
    if (start + size > buf.length) throw new Error(`zip entry ${name} runs past the end of the archive`);
    const raw = buf.subarray(start, start + size);
    if (method !== 0 && method !== 8) throw new Error(`zip method ${method} is not supported`);
    entries.push({ name, data: method === 8 ? inflateRawSync(raw, { maxOutputLength: MAX_ENTRY_BYTES }) : Buffer.from(raw) });
    p += 46 + nameLength + extraLength + commentLength;
  }
  return entries;
}

const EMBEDDED_ZIP = /data:application\/zip;base64,([A-Za-z0-9+/=]+)/g;
const ZIP_LOCAL_HEADER = Buffer.from([0x50, 0x4b, 0x03, 0x04]);

/**
 * D68 (Phase 11, PR del token del e2e): the shape of a recovery token, Auth's
 * token_hash (56 lowercase hex, packages/email RECOVERY_TOKEN_HASH), on its own,
 * after "#", or right after any escape that ends in a hex digit: a URL one
 * ("%XX", or "%25XX" encoded twice, such as "%23" and "%2523") or a JSON one
 * ("\uXXXX", such as "\u0023"). The tests register each token they see; this
 * catches one that reaches the artifacts some other way, such as a failed try
 * of an assertion that read the address bar. A longer run of lowercase hex (a
 * SHA-256) or a shorter one is not this shape.
 */
const RECOVERY_TOKEN_SHAPE = /(?:(?<=%(?:25)?[0-9A-Fa-f]{2})|(?<=\\u[0-9A-Fa-f]{4})|(?<![0-9a-f]))[0-9a-f]{56}(?![0-9a-f])/;

function walk(dir, visit) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, visit);
    else if (entry.isFile()) visit(full);
  }
}

// D72: the blob report format these fields were read from (Playwright 1.65).
export const BLOB_REPORT_VERSION = 2;

/**
 * D72: the events of a blob report's event file, one JSON object a line, the
 * first its metadata. The scan (blobPayloads) and the shard check
 * (scripts/e2e-shards.mjs) read only fields of BLOB_REPORT_VERSION, so a line
 * that is not JSON, or a blob of another version, throws rather than go unread.
 * @param {string} jsonl the event file's text
 * @param {string} label names the file in an error
 * @returns {any[]} the events, in order
 */
export function blobEvents(jsonl, label) {
  const events = jsonl.split("\n").flatMap((line, index) => {
    if (line.trim() === "") return [];
    try {
      return [JSON.parse(line)];
    } catch {
      throw new Error(`${label}: line ${index + 1} is not JSON, so it cannot be read`);
    }
  });
  if (events[0]?.method !== "onBlobReportMetadata" || events[0].params?.version !== BLOB_REPORT_VERSION) {
    throw new Error(
      `${label}: not a blob report of version ${BLOB_REPORT_VERSION}: check what the new version keeps as base64 (the scan) and in its events (the shard check) before raising BLOB_REPORT_VERSION`,
    );
  }
  return events;
}

/**
 * D72: the base64 values in the event lines of a shard's blob report, which
 * holds attachment bodies and binary output that way: an attachment's
 * "base64", and the "data" of an onStdIO event whose "isBase64" is true. A line
 * that is not JSON, or a blob of another format version, whose values may be
 * kept another way, fails the scan rather than go unread (blobEvents).
 * @param {string} jsonl the event file's text
 * @param {string} label names the file in an error
 * @returns {Buffer[]} the decoded values, in the order they appear
 */
export function blobPayloads(jsonl, label) {
  const payloads = [];
  const visit = (value) => {
    if (Array.isArray(value)) {
      for (const item of value) visit(item);
      return;
    }
    if (!value || typeof value !== "object") return;
    if (typeof value.base64 === "string") payloads.push(Buffer.from(value.base64, "base64"));
    if (value.isBase64 === true && typeof value.data === "string") payloads.push(Buffer.from(value.data, "base64"));
    for (const item of Object.values(value)) visit(item);
  };
  for (const event of blobEvents(jsonl, label)) visit(event);
  return payloads;
}

/**
 * Looks for each secret, as is and URL-encoded, in every file under
 * artifactsDir, in the zips embedded in its HTML files and in its own zips (a
 * shard's blob report, D72, with the base64 values of its event lines decoded),
 * all extracted to extractDir so gitleaks can read them too. One level of zip:
 * a zip inside a zip fails the scan. Returns in hits
 * the files with a secret and in tokens the files with a value shaped like a
 * recovery token.
 */
export function scanArtifacts(artifactsDir, extractDir, secrets) {
  const needles = [...new Set(secrets.flatMap((s) => [s, encodeURIComponent(s)]))].map((s) => Buffer.from(s));
  const hits = [];
  const tokens = [];
  let files = 0;
  const check = (label, data) => {
    files++;
    if (needles.some((needle) => data.includes(needle))) hits.push(label);
    if (RECOVERY_TOKEN_SHAPE.test(data.toString("latin1"))) tokens.push(label);
  };
  const extract = (out, name, data) => {
    // One level of zip only: a zip inside one (a trace, were tracing ever turned on) fails the scan rather
    // than be searched as compressed bytes.
    if (name.endsWith(".zip") || data.subarray(0, 4).equals(ZIP_LOCAL_HEADER)) throw new Error(`zip inside a zip: ${name}: the scan reads one level of zip`);
    const target = path.join(out, name);
    const rel = path.relative(out, target);
    if (rel === "" || rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) throw new Error(`zip entry outside its folder: ${name}`);
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, data);
  };
  walk(artifactsDir, (file) => {
    const data = readFileSync(file);
    const label = path.relative(artifactsDir, file);
    check(label, data);
    if (file.endsWith(".zip")) {
      const out = path.join(extractDir, `${label}-entries`);
      for (const entry of unzipEntries(data)) {
        extract(out, entry.name, entry.data);
        check(`${label} (zip) ${entry.name}`, entry.data);
        if (!entry.name.endsWith(".jsonl")) continue;
        blobPayloads(entry.data.toString("utf-8"), `${label} (zip) ${entry.name}`).forEach((payload, n) => {
          extract(out, `${entry.name}.base64-${n}`, payload);
          check(`${label} (zip) ${entry.name} (base64 value ${n})`, payload);
        });
      }
      return;
    }
    if (!file.endsWith(".html")) return;
    let z = 0;
    for (const match of data.toString("latin1").matchAll(EMBEDDED_ZIP)) {
      const out = path.join(extractDir, `${label}.zip-${z++}`);
      for (const entry of unzipEntries(Buffer.from(match[1], "base64"))) {
        extract(out, entry.name, entry.data);
        check(`${label} (embedded) ${entry.name}`, entry.data);
      }
    }
  });
  return { files, hits, tokens };
}

async function main() {
  const [command, ...args] = process.argv.slice(2);
  if (command === "setup") return setup(args);
  if (command === "cleanup") {
    if (!args[0]) throw new Error("usage: e2e-accounts.mjs cleanup <db-url>");
    const db = new pg.Client({ connectionString: assertLocalDbUrl(args[0]) });
    await db.connect();
    try {
      const done = await cleanup(db);
      console.log(
        `e2e cleanup: deleted ${done.accounts} accounts and ${done.factors} MFA factors; undid ${done.jobChanges} job changes, ${done.payChanges} pay changes and ${done.assessments} assessments on demo data; removed ${done.inboxWorkflows} inbox workflow(s), ${done.configWorkflows} Admin Center workflow version(s), ${done.noticeRows} e2e notice(s), ${done.preferenceRows} notice preference(s), ${done.templateRows} notice text version(s), ${done.adminMemberships} admin group membership(s), ${done.roles} e2e role(s), ${done.picklists} e2e picklist(s), ${done.orgRecords} e2e organization record(s) and ${done.configVersions} e2e configuration version(s)`,
      );
    } finally {
      await db.end();
    }
    return;
  }
  if (command === "scan") {
    const [artifactsDir, extractDir] = args;
    if (!extractDir) throw new Error("usage: e2e-accounts.mjs scan <artifacts-dir> <extract-dir>");
    const secrets = runSecrets(privateDir());
    if (!existsSync(artifactsDir) || !statSync(artifactsDir).isDirectory()) {
      console.log("e2e scan: no artifacts");
      return;
    }
    mkdirSync(extractDir, { recursive: true });
    const { files, hits, tokens } = scanArtifacts(artifactsDir, extractDir, secrets);
    for (const hit of hits) console.error(`::error::an e2e secret appears in the artifacts: ${hit}`);
    for (const token of tokens) console.error(`::error::a value shaped like a recovery token (56 hex) appears in the artifacts: ${token}`);
    if (hits.length > 0 || tokens.length > 0) process.exit(1);
    console.log(`e2e scan: ${secrets.length} secrets, ${files} files (embedded report files included), no match, no recovery-token shape`);
    return;
  }
  if (command === "scan-shape") {
    // D72: the e2e-report job's artifacts, merged from every shard. Each shard's
    // secrets never leave its job, whose own scan looked for them; this one looks
    // for the recovery-token shape in what the merge wrote.
    const [artifactsDir, extractDir] = args;
    if (!extractDir) throw new Error("usage: e2e-accounts.mjs scan-shape <artifacts-dir> <extract-dir>");
    if (!existsSync(artifactsDir) || !statSync(artifactsDir).isDirectory()) throw new Error(`no merged artifacts at ${artifactsDir}`);
    mkdirSync(extractDir, { recursive: true });
    const { files, tokens } = scanArtifacts(artifactsDir, extractDir, []);
    for (const token of tokens) console.error(`::error::a value shaped like a recovery token (56 hex) appears in the artifacts: ${token}`);
    if (tokens.length > 0) process.exit(1);
    console.log(`e2e scan of the merged shards: ${files} files (embedded report files included), no recovery-token shape; each shard's scan looked for its own secrets`);
    return;
  }
  throw new Error("usage: e2e-accounts.mjs setup|scan|scan-shape|cleanup …");
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main().catch((error) => {
    console.error(`::error::${error.message}`);
    process.exit(1);
  });
}
