import type { Metadata } from "next";
import { messages } from "@/lib/i18n/es-MX";
import ConfirmRecovery from "./confirm-recovery";

// D68 (Phase 11 PR 6d-2): where the reset link of the email opens. A public
// path (/auth). The token is in the address's fragment, which the browser
// never sends: the page reads it and hands it to confirmRecovery.
export const metadata: Metadata = {
  // The heading's text: nothing is checked until the person presses «Continuar».
  title: `${messages.passwordReset.heading} · ${messages.app.name}`,
  // Nothing here is for a search engine, and the address held a token.
  robots: { index: false, follow: false },
};

export default function ConfirmRecoveryPage() {
  return <ConfirmRecovery />;
}
