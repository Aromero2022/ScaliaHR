// The one function of react-dom/server this package uses: its types come in @types/react-dom, which only apps/web installs.
declare module "react-dom/server" {
  import type { ReactNode } from "react";
  export function renderToString(node: ReactNode): string;
}
