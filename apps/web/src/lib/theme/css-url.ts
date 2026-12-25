// D18 (Phase 11, PR 7f-2): an address as a CSS url() for a custom property set
// in a style attribute (--glass-photo). The addresses come from the server
// (/api/brand, /api/files) or from URL.createObjectURL; the quote, the
// backslash and the line ends are escaped all the same, so a value can never
// end the string and add a declaration of its own.

export function cssUrl(address: string): string {
  return `url("${address.replace(/["\\\n\r\f]/g, (c) => `\\${c.charCodeAt(0).toString(16)} `)}")`;
}
