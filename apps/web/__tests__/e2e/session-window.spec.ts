// D67 (Phase 11 PR 5i): a Server Action sent while the session's token is
// inside auth-js's 90 s renewal window. Before PR 5i the request renewed the
// session and wrote its cookie; Next.js 15.5 then painted the route again in
// the action's answer, and the React it ships lost the ping
// (facebook/react#36134), so the form's transition stayed pending for good
// (D66, «Implementation (Phase 11 PR 5h)»). The token stays valid for its
// 900 s (jwt_expiry): the test only moves the expires_at that auth-js reads in the cookie,
// which is what makes the server renew.
import { expect, test, type BrowserContext, type Locator, type Page } from "@playwright/test";
import { generateSync } from "otplib";
import { e2eAccounts, fillSecret, signIn } from "./support/env";
import { openProtected, watchPage } from "./support/pages";

const SUBMITS = 50;
// The write limiter allows 30 per minute and person (src/lib/rate-limit.ts): one send every 2.1 s stays under it.
const SPACING_MS = 2_100;
// Inside auth-js's EXPIRY_MARGIN_MS (90 s) and still valid for a whole action.
const SECONDS_LEFT = 60;

const STEP = (n: number, title: string) => `Paso ${n} de 3: ${title}`;
const field = (dialog: Locator, name: string) => dialog.getByRole("textbox", { name, exact: true });
const stepTitle = (dialog: Locator, n: number, title: string) => dialog.getByRole("heading", { level: 3, name: STEP(n, title) });

type StoredSession = { access_token: string; expires_at: number };

/** The session cookie (one or more chunks, base64url JSON of @supabase/ssr), its chunks in order. */
async function sessionCookie(context: BrowserContext) {
  const cookies = (await context.cookies()).filter((c) => /-auth-token(\.\d+)?$/.test(c.name));
  expect(cookies.length, "session cookie").toBeGreaterThan(0);
  const chunked = cookies.some((c) => /\.\d+$/.test(c.name));
  const ordered = chunked
    ? cookies.filter((c) => /\.\d+$/.test(c.name)).sort((a, b) => Number(a.name.split(".").pop()) - Number(b.name.split(".").pop()))
    : cookies;
  const raw = ordered.map((c) => c.value).join("");
  expect(raw.startsWith("base64-"), "session cookie encoding").toBe(true);
  const session = JSON.parse(Buffer.from(raw.slice("base64-".length), "base64url").toString("utf8")) as StoredSession;
  return { ordered, base: ordered[0].name.replace(/\.\d+$/, ""), session };
}

/** Rewrites the session cookie with expires_at SECONDS_LEFT from now. */
async function moveIntoRenewalWindow(context: BrowserContext): Promise<void> {
  const { ordered, base, session } = await sessionCookie(context);
  session.expires_at = Math.floor(Date.now() / 1000) + SECONDS_LEFT;
  const value = `base64-${Buffer.from(JSON.stringify(session), "utf8").toString("base64url")}`;
  const chunks: string[] = [];
  for (let i = 0; i < value.length; i += 3180) chunks.push(value.slice(i, i + 3180));
  const { domain, path, expires, httpOnly, secure, sameSite } = ordered[0];
  await context.clearCookies({ name: new RegExp(`^${base.replace(/[-.]/g, "\\$&")}(\\.\\d+)?$`) });
  await context.addCookies(
    chunks.map((v, i) => ({ name: chunks.length === 1 ? base : `${base}.${i}`, value: v, domain, path, expires, httpOnly, secure, sameSite })),
  );
}

/**
 * Signs in inside the test, instead of opening the run's saved session (storageStatePath). Auth rotates the
 * refresh token on every renewal and, after its 10 s reuse interval, revokes the whole session when a token
 * comes back that is neither the newest nor its parent (reuse detection). These tests renew, and every later
 * test that opens the same saved session sends the saved token again: once a renewal here has gone two tokens
 * past it, Auth revokes that session for the rest of the run. A session of the test's own keeps its renewals
 * to itself.
 */
async function signInOwnSession(page: Page, who: "admin" | "empleada"): Promise<void> {
  const account = e2eAccounts().accounts[who];
  await page.goto("/login");
  if (who === "empleada") {
    await signIn(page, account.email, /\/dashboard$/);
    return;
  }
  // hr_admin needs AAL2: the same TOTP verification as login.setup.ts.
  await signIn(page, account.email, /\/mfa\/verify\?next=%2Fdashboard$/);
  const secret = account.totp?.secret;
  if (!secret) throw new Error("the admin account has no TOTP factor");
  await fillSecret(page.getByLabel("Código TOTP"), generateSync({ secret }));
  await page.getByRole("button", { name: "Continuar" }).click();
  await expect(page).toHaveURL(/\/dashboard$/);
}

test.describe("Server Action con la sesión por vencer (D67, PR 5i)", () => {
  test(`${SUBMITS} envíos de «Actualizar información personal por pasos» dentro de la ventana de renovación: ninguno queda pendiente ni escribe la sesión`, async ({
    page,
  }) => {
    // Its own budget, like the other long tests: 50 sends spaced by the write limiter. Every wait inside keeps expect's default.
    test.setTimeout(240_000);
    const { demo } = e2eAccounts();
    const problems = watchPage(page);
    await page.setViewportSize({ width: 1280, height: 800 });
    await signInOwnSession(page, "admin");
    await openProtected(page, `/employees/${demo.jobChangeEmployeeId}`);

    // Each action's answer: did it write a cookie, and did Next.js paint the route again in it?
    const answers: { setCookie: boolean; revalidated: string | null }[] = [];
    page.on("response", async (response) => {
      const request = response.request();
      if (request.method() !== "POST" || !(await request.headerValue("next-action"))) return;
      answers.push({ setCookie: (await response.headerValue("set-cookie")) !== null, revalidated: await response.headerValue("x-action-revalidated") });
    });

    await page.getByRole("button", { name: "Tomar Acción" }).click();
    await page.getByRole("menuitem", { name: "Actualizar información personal" }).click();
    const dialog = page.getByRole("dialog", { name: /^Actualizar información personal — / });
    await expect(dialog).toBeVisible();
    await field(dialog, "Apellido").fill("López");
    await field(dialog, "Nombre").fill("Ana");
    await field(dialog, "Nombre").press("Enter");
    await expect(stepTitle(dialog, 2, "Contacto")).toBeFocused();
    // "a@b" passes the browser's check but not the server's schema: every send is answered and nothing is saved.
    const email = field(dialog, "Correo personal");
    await email.fill("a@b");
    await email.press("Enter");
    await expect(stepTitle(dialog, 3, "Domicilio y motivo")).toBeFocused();
    await dialog.getByRole("combobox", { name: "Motivo" }).selectOption({ label: "Cambio de datos" });

    const back = dialog.getByRole("button", { name: "Anterior" });
    let lastSend = 0;
    for (let n = 1; n <= SUBMITS; n++) {
      if (n > 1) {
        // Back on step 3 from the step of the error, with the keyboard.
        await email.press("Enter");
        await expect(stepTitle(dialog, 3, "Domicilio y motivo")).toBeFocused();
      }
      const wait = lastSend + SPACING_MS - Date.now();
      if (wait > 0) await page.waitForTimeout(wait);
      await moveIntoRenewalWindow(page.context());
      lastSend = Date.now();
      await dialog.getByRole("button", { name: "Guardar cambios", exact: true }).click();

      // Answered and settled: the server's error on step 2, and the form no longer pending.
      await expect(stepTitle(dialog, 2, "Contacto"), `send ${n}`).toBeFocused();
      await expect(dialog.getByRole("alert").first(), `send ${n}`).toHaveText("Revisa los campos marcados.");
      await expect(back, `send ${n}: the form stayed pending`).toBeEnabled();
      await expect(dialog.getByRole("button", { name: "Siguiente" }), `send ${n}`).not.toHaveAttribute("aria-busy", "true");
    }

    // The sends, and the action that loaded the dialog's options (loadActionOptions) before them.
    await expect.poll(() => answers.length).toBe(SUBMITS + 1);
    // No action renewed the session nor wrote its cookie; the renewal is left to the next GET.
    expect(answers.filter((a) => a.setCookie)).toEqual([]);
    // The control: a GET in the same window does renew and write the cookie, so the sends did reach the window.
    await moveIntoRenewalWindow(page.context());
    const control = await page.request.get("/api/session");
    expect(control.status()).toBe(200);
    expect(control.headers()["set-cookie"]).toContain("-auth-token");
    expect(problems()).toEqual([]);
  });

  // A key, in the administrator's session (AAL2), and in the employee's a click with no key or pointer event
  // before it, as a screen reader in browse mode or voice control can send.
  const USES: { name: string; who: "admin" | "empleada"; path: () => string; use: (page: Page) => Promise<void> }[] = [
    {
      name: "una tecla, con la sesión del admin (AAL2)",
      who: "admin",
      path: () => `/employees/${e2eAccounts().demo.jobChangeEmployeeId}`,
      use: (page) => page.keyboard.press("Shift"),
    },
    {
      name: "un clic sin tecla ni puntero antes (como el de un lector de pantalla o control por voz), con la sesión de la empleada",
      who: "empleada",
      path: () => "/dashboard",
      use: (page) => page.locator("main").dispatchEvent("click"),
    },
  ];
  for (const { name, who, path, use } of USES) {
    test(`SessionKeeper renueva la sesión con un GET antes de que venza el token, solo si la persona usa la página: ${name}`, async ({ page }) => {
      const problems = watchPage(page);
      // The page's clock: the keeper's timer comes due without waiting the token's 15 minutes.
      await page.clock.install();
      // The keeper is in every protected page's layout.
      await signInOwnSession(page, who);
      await openProtected(page, path());
      const asked: number[] = [];
      page.on("request", (request) => {
        if (new URL(request.url()).pathname === "/api/session") asked.push(Date.now());
      });
      await moveIntoRenewalWindow(page.context());
      const before = (await sessionCookie(page.context())).session;

      // Past the keeper's due time (the token's 900 s less its 75 s) with no use of the page: an idle page asks nothing.
      await page.clock.fastForward("16:00");
      await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(resolve)));
      expect(asked).toEqual([]);

      // The first use asks, and the middleware renews the session on that GET.
      const answer = page.waitForResponse((response) => new URL(response.url()).pathname === "/api/session");
      await use(page);
      const response = await answer;
      expect(response.status()).toBe(200);
      expect(await response.headerValue("cache-control")).toBe("private, no-store");
      expect(((await response.json()) as { expiresIn: number }).expiresIn).toBeGreaterThan(SECONDS_LEFT);
      expect(await response.headerValue("set-cookie")).toContain("-auth-token");
      const after = (await sessionCookie(page.context())).session;
      // The tokens are compared outside the matcher: since D72 a shard's blob report keeps each matcher's
      // expected value, and this one is a live session token.
      expect(after.access_token !== before.access_token, "the access token was renewed").toBe(true);
      expect(after.expires_at).toBeGreaterThan(before.expires_at);
      expect(asked).toHaveLength(1);
      expect(problems()).toEqual([]);
    });
  }
});
