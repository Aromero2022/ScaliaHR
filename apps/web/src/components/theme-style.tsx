"use client";

import { DEFAULT_THEME_CSS } from "@/lib/theme";

// D40: the theme tokens, rendered by a client component. The CSS text then
// travels once per page, in the HTML; the inline RSC payload only names this
// component. From a server component it travelled twice: as the <style> and
// again as that element's props in the payload. A value chosen on the server and
// passed here as a prop would travel twice again.
export function ThemeStyle() {
  return <style dangerouslySetInnerHTML={{ __html: DEFAULT_THEME_CSS }} />;
}
