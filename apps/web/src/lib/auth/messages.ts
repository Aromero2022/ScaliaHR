// D27: Supabase Auth errors are never shown as they come; the user gets one of
// these messages. Status 429 is the only case worth telling apart.

type AuthLikeError = { status?: number } | null | undefined;

/**
 * D68 (PR 6c): with a requested tenant (a subdomain or a company code, D21) the
 * field takes an email or an employee number, and every refusal of the
 * credentials past the limiters says the same: an unknown number, a wrong
 * password, a policy that refuses the number or the email and, for a number,
 * a suspended tenant or an inactive person. Without one, only an email signs in, and the text
 * names only the email. A limiter's refusal (429) and a failure of the lookup
 * or of Auth itself keep their own texts.
 */
export function signInErrorMessage(error: AuthLikeError, withTenant = false): string {
  if (error?.status === 429) return "Demasiados intentos. Espera un momento y vuelve a intentarlo.";
  if (error?.status === 400) return withTenant ? "Correo, número de empleado o contraseña incorrectos." : "Correo o contraseña incorrectos.";
  return "No se pudo iniciar sesión. Intenta de nuevo.";
}

export function mfaErrorMessage(error: AuthLikeError): string {
  if (error?.status === 429) return "Demasiados intentos. Espera un momento y vuelve a intentarlo.";
  if (error?.status === 400 || error?.status === 422) return "El código no es válido o ya venció.";
  return "No se pudo completar la verificación. Intenta de nuevo.";
}

/**
 * D68 (PR 6b-2): what a refused change of the person's own password means,
 * from Auth's error code (GoTrue v2.199.0, checked against the local Auth). The
 * caller turns each into a fixed text; "unknown" goes through safeError.
 */
export type PasswordChangeAuthFailure = "wrong_current" | "same_password" | "weak_password" | "mfa" | "rate_limited" | "unknown";

export function passwordChangeAuthFailure(error: { status?: number; code?: string } | null | undefined): PasswordChangeAuthFailure {
  switch (error?.code) {
    case "current_password_required":
    case "current_password_invalid":
      return "wrong_current";
    case "same_password":
      return "same_password";
    case "weak_password":
      return "weak_password";
    case "insufficient_aal":
      return "mfa";
    case "over_request_rate_limit":
      return "rate_limited";
  }
  return error?.status === 429 ? "rate_limited" : "unknown";
}
