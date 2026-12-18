import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { FONT_STACKS, type FontId } from "@/lib/theme/tokens";

/**
 * D18, D40: the closed list of fonts. Each one is SIL OFL 1.1 with its license
 * next to the files, its files are the ones its README names (by SHA-256),
 * and the app serves them itself: no font host, so the CSP stays 'self'.
 */

const SRC = path.resolve(__dirname, "../../src");
const FONTS = path.join(SRC, "fonts");
const read = (...parts: string[]) => readFileSync(path.join(...parts), "utf8");
const sha256 = (file: string) => createHash("sha256").update(readFileSync(file)).digest("hex");
const FONT_IDS = Object.keys(FONT_STACKS) as FontId[];

// SHA-256 of the OFL 1.1 text from its title to the end, with runs of
// whitespace collapsed to one space. When PR 7b added the fonts, the copies in
// Google Fonts and in each font's own release gave this same digest.
const OFL_1_1_BODY = "0339f4642e8741dea4841c236d258f360ffbe6e2cd3d032fbd0c10d1de8f58d1";
const oflBody = (text: string) => {
  const start = text.indexOf("SIL OPEN FONT LICENSE Version 1.1");
  return start < 0 ? "" : text.slice(start).replace(/\s+/g, " ").trim();
};

// Families whose license reserves a font name: OFL FAQ 2.6 counts a subset as
// a Modified Version, which may not keep that name, so the files must be the
// publisher's own, unmodified.
const RESERVED_NAME: Partial<Record<FontId, string>> = {
  "source-sans-3": "https://raw.githubusercontent.com/adobe-fonts/source-sans/release/",
  "source-serif-4": "https://raw.githubusercontent.com/adobe-fonts/source-serif/release/",
};

/**
 * The localFont() calls of app/fonts.ts by const name, and FONTS, its map from
 * font id to that const. The compiler checks that FONTS has every id; this ties
 * each id to its own call.
 */
function loadedFonts() {
  const text = read(SRC, "app/fonts.ts");
  const calls = new Map([...text.matchAll(/const (\w+) = localFont\(\{([\s\S]*?)\n\}\);/g)].map((m) => [m[1], m[2]]));
  const map = text.match(/export const FONTS = \{([\s\S]*?)\n\} satisfies Record<FontId, /)?.[1] ?? "";
  const byId = new Map([...map.matchAll(/^\s*(?:"([\w-]+)": (\w+)|(\w+)),$/gm)].map((m) => (m[3] ? [m[3], m[3]] : [m[1], m[2]])));
  return { text, calls, byId };
}

describe("self-hosted fonts (D18)", () => {
  it("has one folder per font of the closed list, and no other", () => {
    const folders = readdirSync(FONTS, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name);
    expect(folders.sort()).toEqual([...FONT_IDS].sort());
  });

  for (const id of FONT_IDS) {
    describe(id, () => {
      const dir = path.join(FONTS, id);
      const files = readdirSync(dir);
      const readme = read(dir, "README.md");
      const license = read(dir, "OFL.txt");
      const woff2 = files.filter((f) => f.endsWith(".woff2"));

      it("ships only its fonts, the license and the README", () => {
        expect(woff2.length).toBeGreaterThan(0);
        expect(files.sort()).toEqual([...woff2, "OFL.txt", "README.md"].sort());
      });

      it("carries the full SIL Open Font License 1.1 with the copyright line", () => {
        const body = oflBody(license);
        expect(createHash("sha256").update(body).digest("hex")).toBe(OFL_1_1_BODY);
        expect(license.slice(0, license.indexOf("SIL OPEN FONT LICENSE"))).toMatch(/Copyright \d{4}/);
        expect(readme).toContain("SIL Open Font License 1.1, copied in `OFL.txt`");
      });

      it("has exactly the files its README names, with the README's SHA-256", () => {
        const named = [...readme.matchAll(/`([\w.-]+\.woff2)`/g)].map((m) => m[1]);
        expect([...new Set(named)].sort()).toEqual([...woff2].sort());
        const hashes = new Set([...readme.matchAll(/`([0-9a-f]{64})`/g)].map((m) => m[1]));
        expect(hashes.size).toBe(woff2.length);
        for (const file of woff2) {
          expect(hashes, file).toContain(sha256(path.join(dir, file)));
          expect(readFileSync(path.join(dir, file)).subarray(0, 4).toString("latin1"), file).toBe("wOF2");
        }
      });

      const source = RESERVED_NAME[id];
      it(source ? "reserves the name 'Source', so it is the publisher's file, unmodified" : "reserves no font name", () => {
        // The body defines the term; a reservation is in the copyright lines above it.
        const reserves = /Reserved Font Name/.test(license.slice(0, license.indexOf("SIL OPEN FONT LICENSE")));
        expect(reserves).toBe(Boolean(source));
        if (source) {
          expect(readme).toContain(source);
          expect(readme).toContain("unmodified: not subset and not recompressed");
        }
      });

      it("is loaded with next/font/local under --font-<id>, from the files in its folder, preloaded only if it is Inter", () => {
        expect(FONT_STACKS[id].startsWith(`var(--font-${id}), `)).toBe(true);
        const { calls, byId } = loadedFonts();
        const call = calls.get(byId.get(id) ?? "");
        expect(call, `the localFont() call FONTS gives ${id}`).toBeDefined();
        expect(call).toContain(`variable: "--font-${id}",`);
        const files = [...(call ?? "").matchAll(/"\.\.\/fonts\/([\w-]+)\/([\w.-]+)"/g)];
        expect(files.map((m) => m[1]).every((folder) => folder === id)).toBe(true);
        expect(files.map((m) => m[2]).sort()).toEqual([...woff2].sort());
        expect(call?.includes("preload: false")).toBe(id !== "inter");
      });
    });
  }

  it("loads each font once, through FONTS, and nothing else: only Inter, the default preset's font, is preloaded", () => {
    const { text, calls, byId } = loadedFonts();
    expect(text.split("localFont(").length - 1, "localFont() calls").toBe(FONT_IDS.length);
    expect(calls.size).toBe(FONT_IDS.length);
    expect([...byId.keys()].sort()).toEqual([...FONT_IDS].sort());
    expect(new Set(byId.values()).size, "one call per id").toBe(FONT_IDS.length);
  });

  it("puts every font variable on <html>, in the root layout and in global-error", () => {
    expect(read(SRC, "app/fonts.ts")).toMatch(/export const FONT_VARIABLES = Object\.values\(FONTS\)\s*\.map\(\(font\) => font\.variable\)/);
    expect(read(SRC, "app/layout.tsx")).toMatch(/<html\b[^>]*\bclassName=\{FONT_VARIABLES\}/);
    // global-error renders the default theme only, whose stack is Inter's.
    expect(read(SRC, "app/global-error.tsx")).toMatch(/<html\b[^>]*\bclassName=\{inter\.variable\}/);
  });

  it("never loads a font from another host", () => {
    const sources = (dir: string): string[] =>
      readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
        e.isDirectory() ? sources(path.join(dir, e.name)) : /\.(tsx?|css)$/.test(e.name) ? [path.join(dir, e.name)] : [],
      );
    for (const file of sources(SRC)) {
      const text = readFileSync(file, "utf8");
      expect(text, file).not.toContain("next/font/google");
      expect(text, file).not.toMatch(/fonts\.(googleapis|gstatic)\.com|use\.typekit|fonts\.bunny/);
    }
  });
});
