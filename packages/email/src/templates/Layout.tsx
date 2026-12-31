import { Fragment } from "react";
import { NAME_TEXT, type ResolvedBranding } from "../branding.js";
import type { Locale } from "../contract.js";
import { messagesFor } from "../messages.js";
import { Body, Button, Container, Head, Hr, Link, Preview, Section, Text } from "./components.js";
import type { EmailContent } from "./content.js";

const font = "-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif";

const paragraph = {
  color: "#1F2937",
  fontSize: 16,
  lineHeight: "24px",
  margin: "0 0 12px",
  marginTop: 0,
  marginRight: 0,
  marginBottom: 12,
  marginLeft: 0,
} as const;
const noMargin = { margin: 0, marginTop: 0, marginBottom: 0, marginLeft: 0, marginRight: 0 } as const;

/** The HTML version of an email, in the tenant's branding. */
export function Layout(props: { locale: Locale; branding: ResolvedBranding; content: EmailContent }) {
  const { m, t } = messagesFor(props.locale);
  const { branding } = props;
  const { preview, heading, paragraphs, action, footerLinks } = props.content;
  return (
    <html dir="ltr" lang={props.locale}>
      <Head />
      <Preview>{preview}</Preview>
      <Body backgroundColor="#F3F4F6" fontFamily={font} padding="24px 0">
        <Container style={{ maxWidth: 560, backgroundColor: "#FFFFFF", borderRadius: 8, padding: 32 }}>
          <Section style={{ marginBottom: 24 }}>
            {/* PR 7e-2b (D18): the logo for light backgrounds, attached inline (cid:), or the company name in text. */}
            {branding.logo ? (
              <img
                alt={branding.tenantName}
                height={branding.logo.height}
                src={`cid:${branding.logo.cid}`}
                // The attributes keep the size in Outlook; the style lets a wide logo shrink, never stretch, on a
                // narrow screen (WCAG 1.4.10).
                style={{
                  display: "block",
                  outline: "none",
                  border: 0,
                  textDecoration: "none",
                  height: "auto",
                  maxWidth: "100%",
                  width: branding.logo.width,
                }}
                width={branding.logo.width}
              />
            ) : (
              <Text style={{ color: branding.nameColor, ...NAME_TEXT, ...noMargin }}>{branding.tenantName}</Text>
            )}
          </Section>
          <h1 style={{ color: "#111827", fontSize: 22, lineHeight: "30px", margin: "0 0 16px" }}>{heading}</h1>
          {paragraphs.map((lines, i) => (
            <Text key={i} style={paragraph}>
              {lines.map((line, j) => (
                <Fragment key={j}>
                  {j > 0 && <br />}
                  {line}
                </Fragment>
              ))}
            </Text>
          ))}
          {action ? (
            <>
              <Section style={{ margin: "24px 0" }}>
                <Button href={action.url} backgroundColor={branding.primaryColor} color={branding.buttonTextColor}>
                  {action.label}
                </Button>
              </Section>
              <Text style={{ color: "#4B5563", fontSize: 14, marginTop: 16, marginBottom: 16 }}>
                {m.common.linkFallback}{" "}
                <Link href={action.url} color="#1F2937" wordBreak="break-all">
                  {action.url}
                </Link>
              </Text>
            </>
          ) : null}
          <Hr />
          <Text style={{ color: "#6B7280", fontSize: 13, ...noMargin }}>
            {t(m.common.footer, { tenant: branding.tenantName })} {m.common.ignore}
          </Text>
          {footerLinks?.unsubscribeUrl || footerLinks?.preferencesUrl ? (
            <Text style={{ color: "#6B7280", fontSize: 13, margin: "8px 0 0", marginTop: 8, marginRight: 0, marginBottom: 0, marginLeft: 0 }}>
              {footerLinks.unsubscribeUrl ? (
                <Link href={footerLinks.unsubscribeUrl} color="#374151">
                  {m.common.unsubscribe}
                </Link>
              ) : null}
              {footerLinks.unsubscribeUrl && footerLinks.preferencesUrl ? " · " : null}
              {footerLinks.preferencesUrl ? (
                <Link href={footerLinks.preferencesUrl} color="#374151">
                  {m.common.preferences}
                </Link>
              ) : null}
            </Text>
          ) : null}
        </Container>
      </Body>
    </html>
  );
}
