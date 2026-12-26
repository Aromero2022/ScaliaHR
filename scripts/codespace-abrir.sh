#!/usr/bin/env bash
# Opens the app in the browser of the Codespace's desktop (D78; docs/RUNBOOK.md,
# section 15): there localhost is the stack, so MFA and signing out work.
#   npm run codespace:abrir
# Exit codes: 0 the browser has the app; 1 something is missing (stderr says what).
set -euo pipefail

APP_URL="http://localhost:3000"
BROWSER_LOG="${TMPDIR:-/tmp}/codespace-abrir.log"

die() { printf '%s\n' "$@" >&2; exit 1; }

if [ -z "${DISPLAY:-}" ] || ! command -v chromium >/dev/null 2>&1; then
  die "Este comando solo funciona dentro del Codespace, que trae el escritorio y el navegador." \
    "Cómo crearlo: docs/RUNBOOK.md, sección 15."
fi

# curl prints 000 when nothing answers.
health="$(curl -s -o /dev/null -w '%{http_code}' --max-time 10 "$APP_URL/api/health")" || true
if [ "$health" != 200 ]; then
  die "La app no está lista en $APP_URL (respuesta: ${health:-000})." \
    "Corre primero: npm run local:up" \
    "Cuando termine, vuelve a correr: npm run codespace:abrir"
fi

# In Spanish, or Chromium offers to translate the app. basic: it never asks for a keyring.
LANGUAGE=es setsid chromium --password-store=basic --start-maximized "$APP_URL" >"$BROWSER_LOG" 2>&1 </dev/null &
browser=$!
# With a window already open, this process hands it the page and ends with 0.
sleep 3
if ! kill -0 "$browser" 2>/dev/null && ! wait "$browser"; then
  die "El navegador del escritorio no abrió. Detalle: $BROWSER_LOG" \
    "Detén el Codespace, vuelve a abrirlo e inténtalo de nuevo (docs/RUNBOOK.md, sección 15)."
fi

echo "Listo: la app está abierta en el escritorio (pestaña Puertos, 6080 «Escritorio», ícono del globo)."
