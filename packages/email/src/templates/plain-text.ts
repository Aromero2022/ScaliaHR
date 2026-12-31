import type { ResolvedBranding } from "../branding.js";
import type { Locale } from "../contract.js";
import { messagesFor } from "../messages.js";
import type { EmailContent } from "./content.js";

const RULE = "-".repeat(40);

/** White space as HTML shows it, and U+200B as a space too: runs become one, so no value can start a line of its own. */
const line = (text: string) => text.replace(/[ \t\r\n\f\u200B]+/g, " ").replace(/^ | $/g, "");

const link = (label: string, url: string) => (label === url ? url : `${label} ${url}`);

/** The plain-text version of an email: the same texts and links as its HTML, in the same order. */
export function plainText(content: EmailContent, locale: Locale, branding: ResolvedBranding): string {
  const { m, t } = messagesFor(locale);
  const { action, footerLinks } = content;
  const footer = [
    footerLinks?.unsubscribeUrl && link(m.common.unsubscribe, footerLinks.unsubscribeUrl),
    footerLinks?.preferencesUrl && link(m.common.preferences, footerLinks.preferencesUrl),
  ].filter(Boolean);
  const blocks = [
    line(content.heading).toUpperCase(),
    ...content.paragraphs.map((lines) => lines.map(line).join("\n")),
    ...(action ? [link(line(action.label), action.url), `${m.common.linkFallback} ${action.url}`] : []),
    RULE,
    line(`${t(m.common.footer, { tenant: branding.tenantName })} ${m.common.ignore}`),
    ...(footer.length > 0 ? [footer.join(" · ")] : []),
  ];
  return `${line(branding.tenantName)}\n\n\n${blocks.join("\n\n")}`;
}
