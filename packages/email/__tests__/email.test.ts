import { readFileSync } from "node:fs";
import net from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import {
  DEFAULT_BRANDING,
  EMAIL_LOGO_CID,
  EmailJobSchema,
  NAME_TEXT,
  PasswordResetEmailSchema,
  PasswordResetRequestJobSchema,
  RESET_LINK_MINUTES,
  assertAppUrl,
  contrastRatio,
  createSmtpTransport,
  neverDelivered,
  recoveryLink,
  renderEmail,
  resolveBranding,
  TEXT_COLOR,
  textContrastMinimum,
  type EmailJob,
  type EmailJobInput,
} from "../src/index.js";

const APP = { appBaseUrl: "http://localhost:3000" };
const tenantId = "a0000000-0000-0000-0000-000000000001";

function job<T extends EmailJobInput>(input: T): Extract<EmailJob, { template: T["template"] }> {
  return EmailJobSchema.parse(input) as Extract<EmailJob, { template: T["template"] }>;
}

const invitation = job({
  template: "invitation",
  tenantId,
  to: "ana@acme.test",
  data: { acceptUrl: "http://acme-corp.localhost:3000/invite/t1", inviterName: "Elena", inviteeName: "Ana" },
});
// Never a job (D68, PR 6d-2): the worker builds it in memory.
const reset = PasswordResetEmailSchema.parse({
  template: "password_reset",
  tenantId,
  to: "ana@acme.test",
  data: { resetUrl: "http://localhost:3000/reset/t2", expiresInMinutes: 30 },
});
const locked = job({
  template: "account_locked",
  tenantId,
  to: "ana@acme.test",
  data: { lockedForMinutes: 15 },
});
// D68 (PR 6e-1): the Owners' notices about a temporary password. Made-up names; no password and no link.
const temporarySet = job({
  template: "account_password_reset_notice",
  tenantId,
  to: "owner@acme.test",
  data: { event: "temporary_password_set", personName: "Rosa Pérez", employeeId: "EMP-030", actorName: "Ana Torres" },
});
const temporaryChanged = job({
  template: "account_password_reset_notice",
  tenantId,
  to: "owner@acme.test",
  data: { event: "changed_after_reset", personName: "Rosa Pérez", employeeId: null, actorName: null },
});
// D68 (PR 6e-2): the Owners' notice of a link HR asked for. Made-up names; no link.
const linkRequested = job({
  template: "account_password_reset_notice",
  tenantId,
  to: "owner@acme.test",
  data: { event: "reset_link_requested", personName: "Rosa Pérez", employeeId: null, actorName: "Ana Torres" },
});
// D68 (PR 6e-3): the Owners' notice of the factors HR removed, and the person's own. Made-up names; nothing of the factors.
const mfaReset = job({
  template: "account_password_reset_notice",
  tenantId,
  to: "owner@acme.test",
  data: { event: "mfa_reset", personName: "Rosa Pérez", employeeId: null, actorName: "Ana Torres" },
});
const mfaResetPerson = job({ template: "account_mfa_reset", tenantId, to: "rosa@acme.test", data: {} });
const notification = job({
  template: "notification",
  tenantId,
  to: "ana@acme.test",
  data: { title: "Tu solicitud fue aprobada", body: "Primer párrafo.\n\nSegundo párrafo.", actionUrl: "http://localhost:3000/requests/9" },
});

describe("templates", () => {
  it("renders the invitation in Spanish by default", async () => {
    const r = await renderEmail(invitation, { tenantName: "Acme Corp" }, APP);
    expect(r.subject).toBe("Acme Corp te invitó a ScaliaHR");
    expect(r.text).toContain("Elena te invitó a unirte a Acme Corp en ScaliaHR.");
    expect(r.text).toContain("El enlace vence en 72 horas.");
    expect(r.html).toContain('href="http://acme-corp.localhost:3000/invite/t1"');
    expect(r.html).toContain('lang="es"');
  });

  it("renders the invitation in English", async () => {
    const r = await renderEmail({ ...invitation, locale: "en" }, { tenantName: "Acme Corp" }, APP);
    expect(r.subject).toBe("Acme Corp invited you to ScaliaHR");
    expect(r.text).toContain("Elena invited you to join Acme Corp on ScaliaHR.");
  });

  it("renders the password reset in both languages", async () => {
    const es = await renderEmail(reset, { tenantName: "Acme Corp" }, APP);
    expect(es.subject).toBe("Restablece tu contraseña de Acme Corp");
    expect(es.text).toContain("El enlace vence en 30 minutos.");
    const en = await renderEmail({ ...reset, locale: "en" }, { tenantName: "Acme Corp" }, APP);
    expect(en.subject).toBe("Reset your Acme Corp password");
    expect(en.html).toContain('href="http://localhost:3000/reset/t2"');
  });

  it("renders the locked account notice in both languages, with no link (D68, PR 6d-1)", async () => {
    const es = await renderEmail(locked, { tenantName: "Acme Corp" }, APP);
    expect(es.subject).toBe("Tu cuenta de Acme Corp se bloqueó");
    expect(es.text).toContain("Tu cuenta en Acme Corp se bloqueó por varios intentos fallidos de inicio de sesión.");
    expect(es.text).toContain("Podrás volver a intentarlo en 15 minutos");
    expect(es.text).toContain("Si no fuiste tú, cambia tu contraseña");
    expect(es.html).not.toMatch(/<a\s/);
    expect(es.text).not.toMatch(/https?:\/\//);
    const en = await renderEmail({ ...locked, locale: "en" }, { tenantName: "Acme Corp" }, APP);
    expect(en.subject).toBe("Your Acme Corp account was locked");
    expect(en.text).toContain("You can try again in 15 minutes");
  });

  it("says one minute in the singular, the first step of the default lockout", async () => {
    const one = { ...locked, data: { lockedForMinutes: 1 } };
    const es = await renderEmail(one, { tenantName: "Acme Corp" }, APP);
    expect(es.text).toContain("Podrás volver a intentarlo en 1 minuto, o antes");
    expect(es.text).not.toContain("1 minutos");
    const en = await renderEmail({ ...one, locale: "en" }, { tenantName: "Acme Corp" }, APP);
    expect(en.text).toContain("You can try again in 1 minute, or sooner");
    expect(en.text).not.toContain("1 minutes");
  });

  it("renders the Owners' notice of a temporary password in both languages, with no link (D68, PR 6e-1)", async () => {
    const es = await renderEmail(temporarySet, { tenantName: "Acme Corp" }, APP);
    expect(es.subject).toBe("Se creó una contraseña temporal en Acme Corp");
    expect(es.text).toContain("Ana Torres creó una contraseña temporal para Rosa Pérez (número de empleado EMP-030) en Acme Corp.");
    expect(es.text).toContain("La contraseña temporal vence en 24 horas.");
    expect(es.text).toContain("Recibes este aviso porque administras Acme Corp en ScaliaHR.");
    expect(es.html).not.toMatch(/<a\s/);
    expect(es.text).not.toMatch(/https?:\/\//);
    const en = await renderEmail({ ...temporarySet, locale: "en" }, { tenantName: "Acme Corp" }, APP);
    expect(en.subject).toBe("A temporary password was created in Acme Corp");
    expect(en.text).toContain("Ana Torres created a temporary password for Rosa Pérez (employee number EMP-030) in Acme Corp.");
  });

  it("renders the Owners' notice of the first change after a temporary password, without a number when there is none", async () => {
    const es = await renderEmail(temporaryChanged, { tenantName: "Acme Corp" }, APP);
    expect(es.subject).toBe("Se cambió una contraseña temporal en Acme Corp");
    expect(es.text).toContain("Se puso una contraseña nueva en la cuenta de Rosa Pérez en Acme Corp");
    expect(es.text).not.toContain("número de empleado");
    expect(es.text).not.toContain("vence en 24 horas");
    expect(es.html).not.toMatch(/<a\s/);
    const en = await renderEmail({ ...temporaryChanged, locale: "en" }, { tenantName: "Acme Corp" }, APP);
    expect(en.subject).toBe("A temporary password was changed in Acme Corp");
  });

  it("renders a notification with one paragraph per block and a default action label", async () => {
    const r = await renderEmail(notification, { tenantName: "Acme Corp" }, APP);
    expect(r.subject).toBe("Tu solicitud fue aprobada");
    expect(r.text).toContain("Primer párrafo.");
    expect(r.text).toContain("Segundo párrafo.");
    expect(r.text).toContain("Ver en ScaliaHR");
  });

  it("keeps a single line break inside a paragraph, in the HTML and the text (D66, PR 5g)", async () => {
    const r = await renderEmail({ ...notification, data: { ...notification.data, body: "Línea uno\nLínea dos\n\nOtro párrafo" } }, null, APP);
    expect(r.html).toMatch(/Línea uno<br\/?>Línea dos/);
    expect(r.text).toContain("Línea uno\nLínea dos\n\nOtro párrafo");
  });

  it("adds the footer's unsubscribe and preferences links only when the notice carries them (D59, PR 4)", async () => {
    const plain = await renderEmail(notification, null, APP);
    expect(plain.text).not.toContain("Dejar de recibir este aviso por correo");
    expect(plain.text).not.toContain("Elegir qué avisos recibir");
    const links = {
      unsubscribeUrl: "http://acme.localhost:3000/unsubscribe?t=v1.abc.def",
      preferencesUrl: "http://acme.localhost:3000/profile/notifications",
    };
    const both = await renderEmail({ ...notification, data: { ...notification.data, ...links } }, null, APP);
    expect(both.html).toContain('href="http://acme.localhost:3000/unsubscribe?t=v1.abc.def"');
    expect(both.html).toContain('href="http://acme.localhost:3000/profile/notifications"');
    expect(both.text).toContain("Dejar de recibir este aviso por correo");
    const onlyPreferences = await renderEmail(
      { ...notification, data: { ...notification.data, preferencesUrl: links.preferencesUrl } },
      { tenantName: "Acme Corp", locale: "en" },
      APP,
    );
    expect(onlyPreferences.text).toContain("Choose which notices you get");
    expect(onlyPreferences.text).not.toContain("Stop getting this notice by email");
    // The other templates never get them.
    expect((await renderEmail(reset, null, APP)).text).not.toContain("Elegir qué avisos recibir");
  });

  it("falls back to the tenant's platform locale, then Spanish", async () => {
    const en = await renderEmail(reset, { tenantName: "Acme Corp", locale: "en" }, APP);
    expect(en.subject).toBe("Reset your Acme Corp password");
    const es = await renderEmail(reset, null, APP);
    expect(es.subject).toBe("Restablece tu contraseña de ScaliaHR");
  });

  it("escapes HTML coming from job data", async () => {
    const r = await renderEmail(
      { ...notification, data: { ...notification.data, body: '<script>alert("x")</script>' } },
      null,
      APP,
    );
    expect(r.html).not.toContain("<script>");
    expect(r.html).toContain("&lt;script&gt;");
  });
});

describe("branding", () => {
  it("uses the ScaliaHR brand when the tenant has none", async () => {
    const r = await renderEmail(invitation, null, APP);
    expect(r.html).toContain(DEFAULT_BRANDING.primaryColor);
    expect(r.text).toContain("ScaliaHR");
  });

  // PR 7e-2b (D18): the logo is the email copy, attached inline under a fixed Content-ID; never a URL.
  const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

  it("uses the tenant's primary color and its logo, attached inline (cid:) and drawn 40 px high", async () => {
    const r = await renderEmail(invitation, { tenantName: "Acme Corp", primaryColor: "#0F766E", logo: { png, width: 300, height: 80 } }, APP);
    expect(r.html).toContain("#0F766E");
    expect(r.html.match(/<img[^>]*>/g)).toEqual([
      '<img alt="Acme Corp" height="40" src="cid:logo@scaliahr" ' +
        'style="display:block;outline:none;border:0;text-decoration:none;height:auto;max-width:100%;width:150px" width="150"/>',
    ]);
    // The plain text skips the image: it starts with the company name, as without a logo.
    expect(r.text.startsWith("Acme Corp\n\n\nTE DAMOS LA BIENVENIDA A ACME CORP\n")).toBe(true);
    expect(r.attachments).toEqual([{ filename: "logo.png", content: png, contentType: "image/png", cid: EMAIL_LOGO_CID }]);
    expect(EMAIL_LOGO_CID).toBe("logo@scaliahr");
    // With the logo, the name is not in the header's text (the heading still names the company).
    expect(r.html).not.toMatch(/<p[^>]*font-weight:700[^>]*>Acme Corp<\/p>/);
  });

  it("draws a logo shorter than 40 px at its own height, never enlarged", () => {
    expect(resolveBranding({ logo: { png, width: 120, height: 24 } }).logo).toEqual({ cid: EMAIL_LOGO_CID, png, width: 120, height: 24 });
    expect(resolveBranding({ logo: { png, width: 480, height: 80 } }).logo).toMatchObject({ width: 240, height: 40 });
    expect(resolveBranding({ logo: { png, width: 1, height: 80 } }).logo).toMatchObject({ width: 1, height: 40 });
  });

  it("without a logo, the company name in text and no attachment", async () => {
    const r = await renderEmail(invitation, { tenantName: "Acme Corp", primaryColor: "#0F766E" }, APP);
    expect(r.html).not.toContain("<img");
    expect(r.html).toContain(
      '<p style="font-size:20px;line-height:24px;color:#0F766E;font-weight:700;margin:0;margin-top:0;margin-bottom:0;margin-left:0;margin-right:0">Acme Corp</p>',
    );
    expect(r.text.startsWith("Acme Corp\n\n\nTE DAMOS LA BIENVENIDA A ACME CORP\n")).toBe(true);
    expect("attachments" in r).toBe(false);
    for (const logo of [null, undefined, { png: new Uint8Array(0), width: 10, height: 10 }, { png, width: 0, height: 10 }, { png, width: 10, height: 1.5 }]) {
      expect(resolveBranding({ logo }).logo).toBeNull();
    }
  });

  it("ignores a logoUrl (D18: never an external URL) and invalid colors", async () => {
    // The field no longer exists: a caller that still passed one (an old row's shape) gets the name in text.
    const old = { tenantName: "Acme", logoUrl: "https://cdn.acme.test/logo.png", primaryColor: "red" };
    const b = resolveBranding(old);
    expect(b.logo).toBeNull();
    expect(b).not.toHaveProperty("logoUrl");
    expect(b.primaryColor).toBe(DEFAULT_BRANDING.primaryColor);
    const r = await renderEmail(invitation, old, APP);
    expect(r.html).not.toContain("cdn.acme.test");
    expect(r.html).not.toContain("<img");
  });

  it("the company name keeps the published color only when it reaches 3:1 on white (20 px, bold), else the text's gray", async () => {
    // WCAG 1.4.3 as set on 2026-12-22: 4.5:1, or 3:1 only from 18.66 px and bold.
    expect(NAME_TEXT).toEqual({ fontSize: 20, fontWeight: 700 });
    expect(textContrastMinimum(NAME_TEXT)).toBe(3);
    expect(textContrastMinimum({ fontSize: 18.66, fontWeight: 700 })).toBe(3);
    expect(textContrastMinimum({ fontSize: 18.65, fontWeight: 700 })).toBe(4.5);
    expect(textContrastMinimum({ fontSize: 20, fontWeight: 600 })).toBe(4.5);

    // Just above and just below 3:1, measured.
    expect(contrastRatio("#949494", "#FFFFFF")).toBeCloseTo(3.0335, 4);
    expect(contrastRatio("#959595", "#FFFFFF")).toBeCloseTo(2.9953, 4);
    expect(resolveBranding({ primaryColor: "#949494" }).nameColor).toBe("#949494");
    expect(resolveBranding({ primaryColor: "#959595" }).nameColor).toBe(TEXT_COLOR);
    expect(TEXT_COLOR).toBe("#111827");
    expect(contrastRatio(TEXT_COLOR, "#FFFFFF")).toBeGreaterThanOrEqual(4.5);
    // A color the button cannot use (it falls back to Scalia's) still names the company when it reaches 3:1.
    expect(resolveBranding({ primaryColor: "#777777" })).toMatchObject({ primaryColor: DEFAULT_BRANDING.primaryColor, nameColor: "#777777" });

    for (const color of ["#949494", "#959595", "#FACC15", "#0EA5E9", "#0F766E", "#777777", "red", null]) {
      const { nameColor } = resolveBranding({ primaryColor: color });
      expect(contrastRatio(nameColor, "#FFFFFF")).toBeGreaterThanOrEqual(textContrastMinimum(NAME_TEXT));
    }
    const yellow = await renderEmail(invitation, { tenantName: "Acme Corp", primaryColor: "#FACC15" }, APP);
    expect(yellow.html).toMatch(/<p style="font-size:20px;line-height:24px;color:#111827;font-weight:700;[^"]*">Acme Corp<\/p>/);
    expect(yellow.html).not.toMatch(/color:#FACC15;font-weight:700/);
  });

  it("picks button text with at least 4.5:1 contrast, or falls back to the default color", () => {
    const yellow = resolveBranding({ primaryColor: "#FACC15" });
    expect(yellow.buttonTextColor).toBe("#111827");
    expect(contrastRatio(yellow.primaryColor, yellow.buttonTextColor)).toBeGreaterThanOrEqual(4.5);

    const gray = resolveBranding({ primaryColor: "#777777" });
    expect(gray.primaryColor).toBe(DEFAULT_BRANDING.primaryColor);
    expect(contrastRatio(gray.primaryColor, gray.buttonTextColor)).toBeGreaterThanOrEqual(4.5);
  });
});

describe("links", () => {
  it("allows the app origin and its tenant subdomains", () => {
    expect(assertAppUrl("http://localhost:3000/x", APP.appBaseUrl)).toBe("http://localhost:3000/x");
    expect(assertAppUrl("http://acme.localhost:3000/x", APP.appBaseUrl)).toBe("http://acme.localhost:3000/x");
  });

  it.each([
    "https://evil.example/reset",
    "http://localhost.evil.example:3000/x",
    "http://localhost:4000/x",
    "https://localhost:3000/x",
    "http://user:pass@localhost:3000/x",
  ])("rejects %s", (url) => {
    expect(() => assertAppUrl(url, APP.appBaseUrl)).toThrow();
  });

  it("refuses to render a job whose link leaves the app", async () => {
    const evil = { ...reset, data: { ...reset.data, resetUrl: "https://evil.example/reset" } };
    await expect(renderEmail(evil, null, APP)).rejects.toThrow(/outside the app origin/);
  });

  it.each(["unsubscribeUrl", "preferencesUrl"] as const)("refuses a notice whose %s leaves the app", async (key) => {
    const evil = { ...notification, data: { ...notification.data, [key]: "https://evil.example/unsubscribe" } };
    await expect(renderEmail(evil, null, APP)).rejects.toThrow(/outside the app origin/);
  });
});

describe("job contract", () => {
  it("applies defaults", () => {
    const parsed = EmailJobSchema.parse({ template: "invitation", tenantId, to: "a@b.test", data: { acceptUrl: "http://localhost:3000/i" } });
    expect(parsed.template === "invitation" && parsed.data.expiresInHours).toBe(72);
  });

  it("renders the reset link HR asked for with its own text, never the «ignore it» line (D68, PR 6e-2)", async () => {
    const hr = PasswordResetEmailSchema.parse({ ...reset, data: { ...reset.data, requestedBy: "hr" } });
    const es = await renderEmail(hr, { tenantName: "Acme Corp" }, APP);
    expect(es.subject).toBe("Restablece tu contraseña de Acme Corp");
    expect(es.text).toContain("El área de Recursos Humanos de Acme Corp pidió que elijas una contraseña nueva para tu cuenta.");
    expect(es.text).toContain("Tu contraseña anterior ya no funciona. Si el enlace vence, pide otro a Recursos Humanos.");
    expect(es.text).not.toContain("Recibimos una solicitud");
    expect(es.text).not.toContain("tu contraseña no cambia");
    expect(es.html).toContain('href="http://localhost:3000/reset/t2"');
    const en = await renderEmail({ ...hr, locale: "en" }, { tenantName: "Acme Corp" }, APP);
    expect(en.text).toContain("Human Resources at Acme Corp asked you to choose a new password for your account.");
    expect(en.text).toContain("Your old password no longer works.");
    // The person's own request keeps 6d-2's text.
    const self = await renderEmail(reset, { tenantName: "Acme Corp" }, APP);
    expect(self.text).toContain("Recibimos una solicitud para restablecer la contraseña de tu cuenta en Acme Corp.");
    expect(self.text).toContain("Si no lo solicitaste, ignora este correo: tu contraseña no cambia.");
    expect(self.text).not.toContain("Recursos Humanos");
  });

  it("renders the Owners' notice of a link HR asked for in both languages, with no link (D68, PR 6e-2)", async () => {
    const es = await renderEmail(linkRequested, { tenantName: "Acme Corp" }, APP);
    expect(es.subject).toBe("Se pidió un enlace de restablecimiento en Acme Corp");
    expect(es.text).toContain("Ana Torres pidió un enlace de un solo uso para restablecer la contraseña de Rosa Pérez en Acme Corp.");
    expect(es.text).toContain("El enlace llega solo al correo de la persona y vence en 15 minutos.");
    expect(es.text).not.toContain("número de empleado");
    expect(es.text).not.toContain("contraseña temporal");
    expect(es.html).not.toMatch(/<a\s/);
    expect(es.text).not.toMatch(/https?:\/\//);
    const withNumber = await renderEmail({ ...linkRequested, data: { ...linkRequested.data, employeeId: "EMP-031" } }, { tenantName: "Acme Corp" }, APP);
    expect(withNumber.text).toContain("de Rosa Pérez (número de empleado EMP-031) en Acme Corp.");
    const en = await renderEmail({ ...linkRequested, locale: "en" }, { tenantName: "Acme Corp" }, APP);
    expect(en.subject).toBe("A reset link was requested in Acme Corp");
    expect(en.text).toContain("Ana Torres requested a one-time link to reset the password of Rosa Pérez in Acme Corp.");
  });

  it("renders the Owners' notice of an MFA reset in both languages, with no link (D68, PR 6e-3)", async () => {
    const es = await renderEmail(mfaReset, { tenantName: "Acme Corp" }, APP);
    expect(es.subject).toBe("Se restableció la verificación en dos pasos (MFA) de una cuenta en Acme Corp");
    expect(es.text).toContain("Ana Torres quitó los métodos de verificación en dos pasos (MFA) de la cuenta de Rosa Pérez en Acme Corp.");
    expect(es.text).toContain("Se cerraron todas las sesiones de la persona.");
    expect(es.text).not.toContain("número de empleado");
    expect(es.text).not.toContain("contraseña temporal");
    expect(es.text).not.toContain("enlace");
    expect(es.html).not.toMatch(/<a\s/);
    expect(es.text).not.toMatch(/https?:\/\//);
    const withNumber = await renderEmail({ ...mfaReset, data: { ...mfaReset.data, employeeId: "EMP-032" } }, { tenantName: "Acme Corp" }, APP);
    expect(withNumber.text).toContain("de la cuenta de Rosa Pérez (número de empleado EMP-032) en Acme Corp.");
    const en = await renderEmail({ ...mfaReset, locale: "en" }, { tenantName: "Acme Corp" }, APP);
    expect(en.subject).toBe("Two-step verification (MFA) was reset for an account in Acme Corp");
    expect(en.text).toContain("Ana Torres removed the two-step verification (MFA) methods of the account of Rosa Pérez in Acme Corp.");
    expect(en.text).not.toMatch(/https?:\/\//);
  });

  it("renders the person's notice of an MFA reset in both languages, with no link (D68, PR 6e-3)", async () => {
    const es = await renderEmail(mfaResetPerson, { tenantName: "Acme Corp" }, APP);
    expect(es.subject).toBe("Se restableció tu verificación en dos pasos en Acme Corp");
    expect(es.html).toContain("Se restableció tu verificación en dos pasos</h1>");
    expect(es.text).toContain(
      "El área de Recursos Humanos de Acme Corp quitó los métodos de verificación en dos pasos (MFA) de tu cuenta, y se cerraron tus sesiones abiertas.",
    );
    expect(es.text).toContain("La próxima vez que inicies sesión con tu contraseña, configura un método nuevo si tu empresa lo pide.");
    expect(es.text).toContain("Si no pediste este cambio, avisa de inmediato a Recursos Humanos.");
    expect(es.html).not.toMatch(/<a\s/);
    expect(es.text).not.toMatch(/https?:\/\//);
    const en = await renderEmail({ ...mfaResetPerson, locale: "en" }, null, APP);
    expect(en.subject).toBe("Your two-step verification was reset in ScaliaHR");
    expect(en.text).toContain("If you did not ask for this change, tell Human Resources right away.");
    expect(en.html).not.toMatch(/<a\s/);
  });

  it("accepts the jobs of an MFA reset (D68, PR 6e-3)", () => {
    expect(EmailJobSchema.safeParse({ template: "account_mfa_reset", tenantId, to: "a@b.test", data: {} }).success).toBe(true);
    expect(
      EmailJobSchema.safeParse({
        template: "account_password_reset_notice",
        tenantId,
        to: "a@b.test",
        data: { event: "mfa_reset", personName: "R", employeeId: "E-1", actorName: "A" },
      }).success,
    ).toBe(true);
  });

  it.each([
    { template: "invitation", tenantId, to: "not-an-email", data: { acceptUrl: "http://localhost:3000/i" } },
    { template: "welcome", tenantId, to: "a@b.test", data: {} },
    // D68 (PR 6d-2): no email.send job carries a reset link, however well formed.
    { template: "password_reset", tenantId, to: "a@b.test", data: { resetUrl: "http://localhost:3000/r" } },
    { template: "password_reset", tenantId, to: "a@b.test", data: { resetUrl: "http://localhost:3000/r", expiresInMinutes: 15 } },
    { template: "account_locked", tenantId, to: "a@b.test", data: { lockedForMinutes: 0 } },
    { template: "account_locked", tenantId, to: "a@b.test", data: { lockedForMinutes: 61 } },
    { template: "account_locked", tenantId, to: "a@b.test", data: { lockedForMinutes: 5, resetUrl: "http://localhost:3000/r" } },
    // D68 (PR 6e-1): the Owners' notice takes no other field (a password or a link), and its actor goes with the set only.
    ...[
      { event: "temporary_password_set", personName: "R", employeeId: null, actorName: "A", password: "x" },
      { event: "temporary_password_set", personName: "R", employeeId: null, actorName: "A", url: "http://localhost:3000/r" },
      { event: "temporary_password_set", personName: "R", employeeId: null, actorName: null },
      { event: "changed_after_reset", personName: "R", employeeId: null, actorName: "A" },
      { event: "reset", personName: "R", employeeId: null, actorName: null },
      { event: "changed_after_reset", personName: " ", employeeId: null, actorName: null },
      // D68 (PR 6e-2): the link's notice names who asked, and never carries the link.
      { event: "reset_link_requested", personName: "R", employeeId: null, actorName: null },
      { event: "reset_link_requested", personName: "R", employeeId: null, actorName: "A", resetUrl: "http://localhost:3000/r" },
      // D68 (PR 6e-3): the MFA reset's notice names who did it, and carries nothing of the factors.
      { event: "mfa_reset", personName: "R", employeeId: null, actorName: null },
      { event: "mfa_reset", personName: "R", employeeId: null, actorName: "A", factorId: "f" },
      { event: "mfa_reset", personName: "R", employeeId: null, actorName: "A", secret: "s" },
    ].map((data) => ({ template: "account_password_reset_notice", tenantId, to: "a@b.test", data })),
    // D68 (PR 6e-3): the person's notice takes no data at all: no link, no name, nothing of the factors.
    { template: "account_mfa_reset", tenantId, to: "a@b.test", data: { url: "http://localhost:3000/mfa/enroll" } },
    { template: "account_mfa_reset", tenantId, to: "a@b.test", data: { factorName: "Mi teléfono" } },
    { template: "account_mfa_reset", tenantId, to: "a@b.test" },
    { template: "account_mfa_reset", tenantId, to: "not-an-email", data: {} },
    { template: "notification", tenantId, to: "a@b.test", data: { title: "T", body: "B", actionLabel: "Go" } },
    { template: "notification", tenantId, to: "a@b.test", locale: "fr", data: { title: "T", body: "B" } },
  ])("rejects an invalid job %#", (input) => {
    expect(EmailJobSchema.safeParse(input).success).toBe(false);
  });
});

describe("password reset (D68, PR 6d-2)", () => {
  const request = {
    template: "password_reset_request",
    tenantId,
    userId: "e0000000-0000-0000-0000-000000000001",
    requestId: "req-1",
    requestedAt: "2026-12-15T00:00:00.000Z",
  } as const;
  const tokenHash = "a".repeat(56);

  it("the request job carries the account only, and email.send accepts it", () => {
    expect(EmailJobSchema.parse(request)).toEqual(request);
  });

  it.each([
    ["to", { to: "typed@example.test" }],
    ["data", { data: { resetUrl: "http://localhost:3000/r" } }],
    ["resetUrl", { resetUrl: "http://localhost:3000/r" }],
    ["token", { token: tokenHash }],
    ["locale", { locale: "es" }],
  ])("the request job refuses an extra %s", (_key, extra) => {
    expect(PasswordResetRequestJobSchema.safeParse({ ...request, ...extra }).success).toBe(false);
    expect(EmailJobSchema.safeParse({ ...request, ...extra }).success).toBe(false);
  });

  it.each([
    ["tenantId", "nope"],
    ["userId", "nope"],
    ["requestId", ""],
    ["requestId", "x".repeat(129)],
    ["requestedAt", "yesterday"],
  ])("the request job refuses an invalid %s", (key, value) => {
    expect(PasswordResetRequestJobSchema.safeParse({ ...request, [key]: value }).success).toBe(false);
  });

  it.each(["tenantId", "userId", "requestId", "requestedAt"])("the request job refuses a missing %s", (key) => {
    const partial: Record<string, unknown> = { ...request };
    delete partial[key];
    expect(PasswordResetRequestJobSchema.safeParse(partial).success).toBe(false);
  });

  it("the reset email defaults to RESET_LINK_MINUTES and refuses bad links", () => {
    const parsed = PasswordResetEmailSchema.parse({ template: "password_reset", tenantId, to: "a@b.test", data: { resetUrl: "http://localhost:3000/r" } });
    expect(parsed.data.expiresInMinutes).toBe(RESET_LINK_MINUTES);
    // D68 (PR 6e-2): the person's own request unless the worker says HR asked.
    expect(parsed.data.requestedBy).toBe("self");
    expect(PasswordResetEmailSchema.safeParse({ ...parsed, data: { ...parsed.data, requestedBy: "manager" } }).success).toBe(false);
    expect(PasswordResetEmailSchema.safeParse({ ...parsed, tenantId: "nope" }).success).toBe(false);
    expect(PasswordResetEmailSchema.safeParse({ ...parsed, data: { resetUrl: "ftp://localhost/r" } }).success).toBe(false);
  });

  it("RESET_LINK_MINUTES is Auth's otp_expiry in supabase/config.toml", () => {
    const config = readFileSync(new URL("../../../supabase/config.toml", import.meta.url), "utf8");
    const expiry = /^otp_expiry\s*=\s*(\d+)\s*$/m.exec(config);
    expect(expiry?.[1]).toBe(String(RESET_LINK_MINUTES * 60));
  });

  it("the link goes to the tenant's /auth/confirm with the token in the fragment only", () => {
    const link = new URL(recoveryLink("http://localhost:3000", "acme-corp", tokenHash));
    expect(link.origin).toBe("http://acme-corp.localhost:3000");
    expect(link.pathname).toBe("/auth/confirm");
    expect(link.search).toBe("");
    expect(link.hash).toBe(`#${tokenHash}`);
  });

  it.each([
    ["too short", "a".repeat(55)],
    ["too long", "a".repeat(57)],
    ["upper case", "A".repeat(56)],
    ["a PKCE token", `pkce_${"a".repeat(51)}`],
    ["with a query", `${"a".repeat(50)}?x=1&y`],
  ])("the link refuses a token hash that is %s", (_label, hash) => {
    expect(() => recoveryLink("http://localhost:3000", "acme-corp", hash)).toThrow(/SHA-224/);
  });

  it("the error of a refused token hash never repeats it", () => {
    const hash = `${"b".repeat(55)}Z`;
    expect(() => recoveryLink("http://localhost:3000", "acme-corp", hash)).toThrow(expect.objectContaining({ message: expect.not.stringContaining(hash) }));
  });
});

/** A local SMTP server that answers each command as `reply` says (default 250), then does `afterData` with the message. */
function smtpServer(reply: { rcpt?: string; afterData: (socket: net.Socket) => void }): Promise<net.Server> {
  return new Promise((resolve) => {
    const server = net.createServer((socket) => {
      socket.on("error", () => undefined);
      socket.write("220 test ESMTP\r\n");
      let buffer = "";
      let inData = false;
      socket.on("data", (chunk) => {
        buffer += chunk.toString();
        for (let end = buffer.indexOf("\r\n"); end >= 0; end = buffer.indexOf("\r\n")) {
          const line = buffer.slice(0, end);
          buffer = buffer.slice(end + 2);
          if (inData) {
            if (line === ".") {
              inData = false;
              reply.afterData(socket);
            }
            continue;
          }
          const command = line.split(" ")[0]!.toUpperCase();
          if (command === "RCPT" && reply.rcpt) socket.write(`${reply.rcpt}\r\n`);
          else if (command === "DATA") {
            inData = true;
            socket.write("354 go ahead\r\n");
          } else if (command === "QUIT") socket.end("221 bye\r\n");
          else socket.write("250 ok\r\n");
        }
      });
    });
    server.listen(0, "127.0.0.1", () => resolve(server));
  });
}

describe("a failed send (D68, PR 6e-2)", () => {
  const servers: net.Server[] = [];
  afterEach(() => {
    for (const server of servers.splice(0)) server.close();
  });

  /** The error of one real send through createSmtpTransport (nodemailer) to the port. */
  async function sendTo(port: number): Promise<unknown> {
    const transport = createSmtpTransport({ host: "127.0.0.1", port });
    try {
      await transport.send({ from: "rh@acme.test", to: "ana@acme.test", subject: "s", html: "<p>t</p>", text: "t" });
      return null;
    } catch (error) {
      return error;
    } finally {
      await transport.close();
    }
  }

  async function listening(reply: Parameters<typeof smtpServer>[0]): Promise<number> {
    const server = await smtpServer(reply);
    servers.push(server);
    return (server.address() as net.AddressInfo).port;
  }

  it("never delivered: a server that is down (no connection), a recipient refused, a message refused after DATA", async () => {
    const down = await smtpServer({ afterData: () => undefined });
    const port = (down.address() as net.AddressInfo).port;
    await new Promise((resolve) => down.close(resolve));
    const refusedConnection = await sendTo(port);
    expect(refusedConnection).toMatchObject({ syscall: "connect" });
    expect(neverDelivered(refusedConnection)).toBe(true);

    const recipient = await sendTo(await listening({ rcpt: "550 no such mailbox", afterData: (socket) => socket.write("250 ok\r\n") }));
    expect(recipient).toMatchObject({ responseCode: 550 });
    expect(neverDelivered(recipient)).toBe(true);

    const message = await sendTo(await listening({ afterData: (socket) => socket.write("421 try again later\r\n") }));
    expect(message).toMatchObject({ responseCode: 421 });
    expect(neverDelivered(message)).toBe(true);
  });

  it("uncertain: a connection cut after the message was sent (it may have been delivered)", async () => {
    const cut = await sendTo(await listening({ afterData: (socket) => socket.destroy() }));
    expect(cut).toBeInstanceOf(Error);
    expect(neverDelivered(cut)).toBe(false);
    // Positive control: the same server, answering, delivers.
    expect(await sendTo(await listening({ afterData: (socket) => socket.write("250 queued\r\n") }))).toBeNull();
  });

  it("reads only a numeric reply code or a failed connect; never the text", () => {
    expect(neverDelivered(Object.assign(new Error("getaddrinfo ENOTFOUND"), { code: "EDNS", syscall: "getaddrinfo" }))).toBe(true);
    expect(neverDelivered(Object.assign(new Error("socket closed"), { code: "ESOCKET", syscall: "read" }))).toBe(false);
    expect(neverDelivered(Object.assign(new Error("timeout"), { code: "ETIMEDOUT", responseCode: "550" }))).toBe(false);
    expect(neverDelivered(new Error("550 in the text only"))).toBe(false);
    expect(neverDelivered("550")).toBe(false);
    expect(neverDelivered(null)).toBe(false);
  });
});
