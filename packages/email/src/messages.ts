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
    },
    account_locked: {
      subject: "Tu cuenta de {tenant} se bloqueó",
      heading: "Tu cuenta se bloqueó",
      body: "Tu cuenta en {tenant} se bloqueó por varios intentos fallidos de inicio de sesión.",
      duration: "Podrás volver a intentarlo en {minutes} minutos, o antes si el área de Recursos Humanos desbloquea tu cuenta.",
      durationOne: "Podrás volver a intentarlo en 1 minuto, o antes si el área de Recursos Humanos desbloquea tu cuenta.",
      notYou: "Si no fuiste tú, cambia tu contraseña en cuanto vuelvas a entrar.",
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
    },
    account_locked: {
      subject: "Your {tenant} account was locked",
      heading: "Your account was locked",
      body: "Your {tenant} account was locked after several failed sign-in attempts.",
      duration: "You can try again in {minutes} minutes, or sooner if Human Resources unlocks your account.",
      durationOne: "You can try again in 1 minute, or sooner if Human Resources unlocks your account.",
      notYou: "If it was not you, change your password as soon as you sign in again.",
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
