/**
 * D82: what an email says, in order. Every template returns one of these, and both versions of the email are written
 * from it: the HTML by Layout and the plain text by plainText. No version is made from the other.
 */
export interface EmailContent {
  /** The line an inbox shows next to the subject. */
  preview: string;
  heading: string;
  /** Each paragraph as its lines: a line break inside a value stays a space, as in HTML. */
  paragraphs: string[][];
  action?: { url: string; label: string };
  /** D59 (PR 4): a notice's links to unsubscribe from it and to the person's preferences. */
  footerLinks?: { unsubscribeUrl?: string; preferencesUrl?: string };
}
