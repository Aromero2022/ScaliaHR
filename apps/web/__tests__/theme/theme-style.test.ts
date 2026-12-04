import { readFileSync } from "node:fs";
import path from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { DEFAULT_THEME_CSS } from "@/lib/theme";
import { ThemeStyle } from "@/components/theme-style";

/**
 * D40, D60 (#107, option a): the theme's CSS reaches the page once. ThemeStyle
 * is a client component, so the inline RSC payload only names it; the root
 * layout, a server component, must not inline the text itself again.
 */
const source = (rel: string) => readFileSync(path.join(__dirname, "../../src", rel), "utf8");

describe("the theme's <style> (D40)", () => {
  it("renders the default theme's CSS, unchanged", () => {
    expect(renderToStaticMarkup(createElement(ThemeStyle))).toBe(`<style>${DEFAULT_THEME_CSS}</style>`);
  });

  it("is a client component, and the root layout renders it instead of the text", () => {
    expect(source("components/theme-style.tsx").startsWith('"use client";')).toBe(true);
    const layout = source("app/layout.tsx");
    expect(layout).toContain("<ThemeStyle />");
    expect(layout).not.toContain("DEFAULT_THEME_CSS");
  });
});
