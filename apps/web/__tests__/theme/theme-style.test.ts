import { existsSync, readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import { DEFAULT_THEME_CSS } from "@/lib/theme";
import { themeCss } from "@/lib/theme/css";
import { PRESETS } from "@/lib/theme/presets";
import { PRESET_IDS } from "@/lib/theme/tokens";
import { ThemeStyle } from "@/components/theme-style";

/**
 * D40, D18 (PR 7c): the root layout renders the page's theme with a server component, ThemeStyle, and the CSS that
 * getPageTheme() chose (the tenant's published preset or Clean). No client module reaches the other presets, the
 * page theme or the tenant's theme loader: the client bundle keeps Clean's CSS only (D40's update for PR 107).
 * D60's note of PR 7c: the CSS now travels in the HTML and in the RSC payload (payload.spec.ts counts both).
 */
const SRC = path.join(__dirname, "../../src");
const source = (rel: string) => readFileSync(path.join(SRC, rel), "utf8");

function filesUnder(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return filesUnder(full);
    return /\.(ts|tsx)$/.test(entry.name) && !entry.name.endsWith(".d.ts") ? [full] : [];
  });
}

/** The module a specifier names, or null for a package or a file that is not code (CSS, fonts). */
function resolve(from: string, specifier: string): string | null {
  const base = specifier.startsWith("@/") ? path.join(SRC, specifier.slice(2)) : specifier.startsWith(".") ? path.resolve(path.dirname(from), specifier) : null;
  if (base === null || /\.(css|json|woff2|svg|png)$/.test(base)) return null;
  for (const candidate of [base, `${base}.ts`, `${base}.tsx`, path.join(base, "index.ts"), path.join(base, "index.tsx")]) {
    if (existsSync(candidate) && candidate.match(/\.(ts|tsx)$/)) return candidate;
  }
  throw new Error(`${path.relative(SRC, from)}: cannot resolve ${specifier}`);
}

/** Every module of src that a module imports, at any depth (type-only imports included: a stricter guard). */
function reachable(start: string[]): Set<string> {
  const seen = new Set<string>();
  const queue = [...start];
  while (queue.length > 0) {
    const file = queue.pop()!;
    if (seen.has(file)) continue;
    seen.add(file);
    for (const imported of ts.preProcessFile(readFileSync(file, "utf8"), true, true).importedFiles) {
      const target = resolve(file, imported.fileName);
      if (target !== null && !seen.has(target)) queue.push(target);
    }
  }
  return seen;
}

const isClientModule = (file: string) => /^\s*["']use client["'];?/.test(readFileSync(file, "utf8"));

describe("the theme's <style> (D40, D18)", () => {
  it.each(PRESET_IDS)("renders the CSS it is given, unchanged: %s", (id) => {
    const css = themeCss(PRESETS[id]);
    expect(renderToStaticMarkup(createElement(ThemeStyle, { css }))).toBe(`<style data-theme-style="">${css}</style>`);
  });

  it("is a server component, and the root layout renders it once with the page theme's CSS", () => {
    expect(isClientModule(path.join(SRC, "components/theme-style.tsx"))).toBe(false);
    const layout = source("app/layout.tsx");
    expect(layout.split("<ThemeStyle").length - 1).toBe(1);
    expect(layout).toContain("<ThemeStyle css={theme.css} />");
    expect(layout).toContain("const theme = await getPageTheme();");
    expect(layout).toContain("{...themeAttributes(theme.presetId, theme.glassVariant)}");
    expect(layout).not.toMatch(/DEFAULT_THEME_CSS|DEFAULT_THEME_ATTRIBUTES|themeCss\(|PRESETS/);
  });

  it("no client module reaches the five other presets, the page theme or the tenant's theme", () => {
    const clients = filesUnder(SRC).filter(isClientModule);
    expect(clients.length).toBeGreaterThan(20);
    const forbidden = [
      "lib/theme/presets/index.ts",
      ...PRESET_IDS.filter((id) => id !== "clean").map((id) => `lib/theme/presets/${id}.ts`),
      "lib/theme/page-theme.ts",
      "lib/theme/get-tenant-theme.ts",
    ];
    for (const rel of forbidden) expect(existsSync(path.join(SRC, rel)), rel).toBe(true);
    const reached = [...reachable(clients)].map((file) => path.relative(SRC, file).split(path.sep).join("/"));
    expect(reached).toContain("lib/theme/presets/clean.ts");
    expect(reached.filter((rel) => forbidden.includes(rel))).toEqual([]);
    for (const rel of ["lib/theme/page-theme.ts", "lib/theme/get-tenant-theme.ts"]) {
      expect(source(rel).startsWith('import "server-only";'), rel).toBe(true);
    }
  });

  it("the palettes of the logo (PR 7g-4) load with the assistant alone, not with «Tema» or any other page", () => {
    const palettes = ["components/theme-palettes.tsx", "lib/theme/logo-palettes.ts", "lib/theme/logo-pixels.ts"];
    const reachedFrom = (files: string[]) => [...reachable(files)].map((file) => path.relative(SRC, file).split(path.sep).join("/"));
    const pages = filesUnder(path.join(SRC, "app"));
    const assistant = pages.filter((file) => file.includes(`${path.sep}theme${path.sep}assistant${path.sep}`));
    expect(reachedFrom(assistant)).toEqual(expect.arrayContaining(palettes));
    const others = reachedFrom(pages.filter((file) => !assistant.includes(file)));
    expect(others).toContain("components/theme-manager.tsx");
    expect(others.filter((rel) => palettes.includes(rel))).toEqual([]);
  });

  it("the default theme stays Clean's CSS", () => {
    expect(DEFAULT_THEME_CSS).toBe(themeCss(PRESETS.clean));
  });
});
