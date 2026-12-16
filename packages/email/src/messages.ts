import type { Locale } from "./contract.js";

type Fill = Record<string, string | number>;

function fill(template: string, values: Fill): string {
  return template.replace(/\{(\w+)\}/g, (_, key: string) => String(values[key] ?? ""));
}

const MESSAGES = {
  es: {
    common: {
      footer: "Enviado por ScaliaHR en nombre de {tenant}.",
      ignore: "Si no esperabas este correo, puedes ignorarlo.",
      linkFallback: "Si el botón no funciona, copia y pega este enlace en tu navegador:",
      unsubscribe: "Dejar de recibir este aviso por correo",
      preferences: "Elegir qué avisos recibir",
    },
    invitation: {
      subject: "{tenant} te invitó a ScaliaHR",
      heading: "Te damos la bienvenida a {tenant}",
      greeting: "Hola {name}:",
      greetingAnonymous: "Hola:",
      bodyWithInviter: "{inviter} te invitó a unirte a {tenant} en ScaliaHR.",
      body: "Te invitaron a unirte a {tenant} en ScaliaHR.",
      cta: "Aceptar invitación",
      expiry: "El enlace vence en {hours} horas.",
    },
    password_reset: {
      subject: "Restablece tu contraseña de {tenant}",
      heading: "Restablece tu contraseña",
      body: "Recibimos una solicitud para restablecer la contraseña de tu cuenta en {tenant}.",
      cta: "Restablecer contraseña",
      expiry: "El enlace vence en {minutes} minutos.",
      notYou: "Si no lo solicitaste, ignora este correo: tu contraseña no cambia.",
      bodyHr: "El área de Recursos Humanos de {tenant} pidió que elijas una contraseña nueva para tu cuenta.",
      noteHr: "Tu contraseña anterior ya no funciona. Si el enlace vence, pide otro a Recursos Humanos.",
    },
    account_locked: {
      subject: "Tu cuenta de {tenant} se bloqueó",
      heading: "Tu cuenta se bloqueó",
      body: "Tu cuenta en {tenant} se bloqueó por varios intentos fallidos de inicio de sesión.",
      duration: "Podrás volver a intentarlo en {minutes} minutos, o antes si el área de Recursos Humanos desbloquea tu cuenta.",
      durationOne: "Podrás volver a intentarlo en 1 minuto, o antes si el área de Recursos Humanos desbloquea tu cuenta.",
      notYou: "Si no fuiste tú, cambia tu contraseña en cuanto vuelvas a entrar.",
    },
    account_password_reset_notice: {
      subjectSet: "Se creó una contraseña temporal en {tenant}",
      headingSet: "Se creó una contraseña temporal",
      bodySet: "{actor} creó una contraseña temporal para {person} en {tenant}.",
      bodySetNumber: "{actor} creó una contraseña temporal para {person} (número de empleado {number}) en {tenant}.",
      detailSet: "La contraseña temporal vence en 24 horas. Al iniciar sesión con ella, la persona tiene que elegir una contraseña nueva antes de ver cualquier dato.",
      subjectChanged: "Se cambió una contraseña temporal en {tenant}",
      headingChanged: "Se cambió una contraseña temporal",
      bodyChanged: "Se puso una contraseña nueva en la cuenta de {person} en {tenant}, con la contraseña temporal que creó Recursos Humanos.",
      bodyChangedNumber:
        "Se puso una contraseña nueva en la cuenta de {person} (número de empleado {number}) en {tenant}, con la contraseña temporal que creó Recursos Humanos.",
      subjectLink: "Se pidió un enlace de restablecimiento en {tenant}",
      headingLink: "Se pidió un enlace de restablecimiento",
      bodyLink: "{actor} pidió un enlace de un solo uso para restablecer la contraseña de {person} en {tenant}.",
      bodyLinkNumber:
        "{actor} pidió un enlace de un solo uso para restablecer la contraseña de {person} (número de empleado {number}) en {tenant}.",
      detailLink: "El enlace llega solo al correo de la persona y vence en 15 minutos. Al enviarse, la contraseña anterior deja de funcionar.",
      why: "Recibes este aviso porque administras {tenant} en ScaliaHR. Si no reconoces este cambio, revisa la bitácora de auditoría.",
    },
    notification: {
      cta: "Ver en ScaliaHR",
    },
  },
  en: {
    common: {
      footer: "Sent by ScaliaHR on behalf of {tenant}.",
      ignore: "If you were not expecting this email, you can ignore it.",
      linkFallback: "If the button does not work, copy and paste this link into your browser:",
      unsubscribe: "Stop getting this notice by email",
      preferences: "Choose which notices you get",
    },
    invitation: {
      subject: "{tenant} invited you to ScaliaHR",
      heading: "Welcome to {tenant}",
      greeting: "Hi {name},",
      greetingAnonymous: "Hi,",
      bodyWithInviter: "{inviter} invited you to join {tenant} on ScaliaHR.",
      body: "You were invited to join {tenant} on ScaliaHR.",
      cta: "Accept invitation",
      expiry: "The link expires in {hours} hours.",
    },
    password_reset: {
      subject: "Reset your {tenant} password",
      heading: "Reset your password",
      body: "We received a request to reset the password of your {tenant} account.",
      cta: "Reset password",
      expiry: "The link expires in {minutes} minutes.",
      notYou: "If you did not ask for this, ignore this email: your password stays the same.",
      bodyHr: "Human Resources at {tenant} asked you to choose a new password for your account.",
      noteHr: "Your old password no longer works. If the link expires, ask Human Resources for another.",
    },
    account_locked: {
      subject: "Your {tenant} account was locked",
      heading: "Your account was locked",
      body: "Your {tenant} account was locked after several failed sign-in attempts.",
      duration: "You can try again in {minutes} minutes, or sooner if Human Resources unlocks your account.",
      durationOne: "You can try again in 1 minute, or sooner if Human Resources unlocks your account.",
      notYou: "If it was not you, change your password as soon as you sign in again.",
    },
    account_password_reset_notice: {
      subjectSet: "A temporary password was created in {tenant}",
      headingSet: "A temporary password was created",
      bodySet: "{actor} created a temporary password for {person} in {tenant}.",
      bodySetNumber: "{actor} created a temporary password for {person} (employee number {number}) in {tenant}.",
      detailSet: "The temporary password expires in 24 hours. Signing in with it, the person has to choose a new password before seeing any data.",
      subjectChanged: "A temporary password was changed in {tenant}",
      headingChanged: "A temporary password was changed",
      bodyChanged: "A new password was set on the account of {person} in {tenant}, with the temporary password that Human Resources created.",
      bodyChangedNumber:
        "A new password was set on the account of {person} (employee number {number}) in {tenant}, with the temporary password that Human Resources created.",
      subjectLink: "A reset link was requested in {tenant}",
      headingLink: "A reset link was requested",
      bodyLink: "{actor} requested a one-time link to reset the password of {person} in {tenant}.",
      bodyLinkNumber: "{actor} requested a one-time link to reset the password of {person} (employee number {number}) in {tenant}.",
      detailLink: "The link goes only to the person's email and expires in 15 minutes. Once it is sent, the old password stops working.",
      why: "You get this notice because you administer {tenant} in ScaliaHR. If you do not recognize this change, check the audit log.",
    },
    notification: {
      cta: "View in ScaliaHR",
    },
  },
} as const;

export type Messages = (typeof MESSAGES)["es"];

export function messagesFor(locale: Locale) {
  const m = MESSAGES[locale];
  return { m, t: fill };
}
