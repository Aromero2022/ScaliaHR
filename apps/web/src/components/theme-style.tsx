// D40, D18 (PR 7c): the theme tokens, rendered by a server component with the
// CSS getPageTheme() chose for the request. The text then travels in the HTML
// and again in the inline RSC payload (D60's note of PR 7c: about 250 B more
// with gzip). A client component would avoid that only by carrying every
// preset's CSS in the client bundle, which keeps Clean's only (lib/theme/index.ts).
export function ThemeStyle({ css }: { css: string }) {
  return <style data-theme-style="" dangerouslySetInnerHTML={{ __html: css }} />;
}
