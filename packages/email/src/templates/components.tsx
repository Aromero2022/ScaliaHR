import type { CSSProperties, ReactNode } from "react";

/**
 * D82: the few pieces the emails need, in place of @react-email/components: tables and inline styles, which is what
 * email clients read. They write the markup that package wrote, so an email looks as it did
 * (__tests__/email-reference.test.ts compares them).
 */

// Outlook for Windows reads the mso- properties, which React's types do not have.
type Style = CSSProperties & { msoPaddingAlt?: string; msoTextRaise?: string };

/** A table that only places its content: assistive technology skips it. */
function Table(props: { style?: Style; rowStyle?: Style; children: ReactNode }) {
  return (
    <table align="center" width="100%" border={0} cellPadding="0" cellSpacing="0" role="presentation" style={props.style}>
      <tbody>
        <tr style={props.rowStyle}>
          <td>{props.children}</td>
        </tr>
      </tbody>
    </table>
  );
}

export function Head() {
  return (
    <head>
      <meta content="text/html; charset=UTF-8" httpEquiv="Content-Type" />
      <meta name="x-apple-disable-message-reformatting" />
    </head>
  );
}

const PREVIEW_LENGTH = 150;
// Invisible characters: without them, an inbox fills the rest of the preview with the start of the email.
const PREVIEW_FILLER = "\u00A0\u200C\u200B\u200D\u200E\u200F\uFEFF";

/** The line an inbox shows next to the subject; the email itself hides it. */
export function Preview(props: { children: string }) {
  const text = props.children.substring(0, PREVIEW_LENGTH);
  return (
    <div
      style={{ display: "none", overflow: "hidden", lineHeight: "1px", opacity: 0, maxHeight: 0, maxWidth: 0 }}
      data-skip-in-text="true"
    >
      {text}
      {text.length < PREVIEW_LENGTH && <div>{PREVIEW_FILLER.repeat(PREVIEW_LENGTH - text.length)}</div>}
    </div>
  );
}

/** Some clients drop the body's styles, so a table repeats the background and carries the font and the padding. */
export function Body(props: { backgroundColor: string; fontFamily: string; padding: string; children: ReactNode }) {
  const { backgroundColor, fontFamily, padding } = props;
  return (
    <body style={{ backgroundColor, margin: 0, padding: 0 }}>
      <table border={0} width="100%" cellPadding="0" cellSpacing="0" role="presentation" align="center">
        <tbody>
          <tr>
            <td style={{ backgroundColor, fontFamily, margin: 0, padding }}>{props.children}</td>
          </tr>
        </tbody>
      </table>
    </body>
  );
}

export function Container(props: { style: Style; children: ReactNode }) {
  return (
    <Table style={props.style} rowStyle={{ width: "100%" }}>
      {props.children}
    </Table>
  );
}

export function Section(props: { style: Style; children: ReactNode }) {
  return <Table style={props.style}>{props.children}</Table>;
}

/** A paragraph. Its style names each margin as well as the shorthand: some clients read only one of the two. */
export function Text(props: { style: Style; children: ReactNode }) {
  return <p style={{ fontSize: 14, lineHeight: "24px", ...props.style }}>{props.children}</p>;
}

export function Link(props: { href: string; color: string; wordBreak?: "break-all"; children: string }) {
  return (
    <a href={props.href} style={{ color: props.color, textDecorationLine: "none", wordBreak: props.wordBreak }} target="_blank">
      {props.children}
    </a>
  );
}

// Outlook for Windows ignores a link's padding: these conditional comments, which only it reads, draw it with spaces.
// React writes no comments, hence the inner HTML: two constants, never data.
const OUTLOOK_PADDING_LEFT = '<!--[if mso]><i style="mso-font-width:500%;mso-text-raise:18" hidden>&#8202;&#8202;</i><![endif]-->';
const OUTLOOK_PADDING_RIGHT = '<!--[if mso]><i style="mso-font-width:500%" hidden>&#8202;&#8202;&#8203;</i><![endif]-->';

/** The email's button: a link of 12 px by 20 px of padding (the Outlook constants above draw the same). */
export function Button(props: { href: string; backgroundColor: string; color: string; children: string }) {
  const style: Style = {
    lineHeight: "100%",
    textDecoration: "none",
    display: "inline-block",
    maxWidth: "100%",
    msoPaddingAlt: "0px",
    backgroundColor: props.backgroundColor,
    borderRadius: 6,
    color: props.color,
    fontSize: 16,
    fontWeight: 600,
    padding: "12px 20px",
    paddingTop: 12,
    paddingRight: 20,
    paddingBottom: 12,
    paddingLeft: 20,
  };
  const label: Style = { maxWidth: "100%", display: "inline-block", lineHeight: "120%", msoPaddingAlt: "0px", msoTextRaise: "9px" };
  return (
    <a href={props.href} style={style} target="_blank">
      <span dangerouslySetInnerHTML={{ __html: OUTLOOK_PADDING_LEFT }} />
      <span style={label}>{props.children}</span>
      <span dangerouslySetInnerHTML={{ __html: OUTLOOK_PADDING_RIGHT }} />
    </a>
  );
}

export function Hr() {
  return <hr style={{ width: "100%", border: "none", borderTop: "1px solid #eaeaea", borderColor: "#E5E7EB", margin: "24px 0" }} />;
}
