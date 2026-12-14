import { describe, expect, it } from "vitest";
import { sourceFiles } from "./source-exports";

/**
 * D69: every post-MFA destination (`next`) is read and built through
 * safeNextPath (lib/auth/next-path.ts), the one check. A new producer that
 * builds `?next=` or sets it on a URL without it, or a new reader of
 * `searchParams.get("next")`, fails here.
 */

const files = sourceFiles();

/** "file:line" of each line that matches `pattern` and does not call safeNextPath. */
function unchecked(pattern: RegExp): string[] {
  return files.flatMap(({ rel, source }) =>
    source.split("\n").flatMap((line, i) => (pattern.test(line) && !/\bsafeNextPath\(/.test(line) ? [`${rel}:${i + 1}`] : [])),
  );
}

describe("the post-MFA destination goes through one check (D69)", () => {
  it("builds every `?next=` with safeNextPath", () => {
    expect(unchecked(/[?&]next=/)).toEqual([]);
  });

  it("sets `next` on a URL only with safeNextPath", () => {
    expect(unchecked(/searchParams\.set\(\s*["']next["']/)).toEqual([]);
  });

  it("reads `next` from the URL only on the two MFA pages, which import the check", () => {
    const readers = files.filter(({ source }) => /searchParams\.get\(\s*["']next["']\s*\)/.test(source));
    expect(readers.map(({ rel }) => rel).sort()).toEqual(["app/(protected)/mfa/enroll/page.tsx", "app/(protected)/mfa/verify/page.tsx"]);
    for (const { rel, source } of readers) {
      expect(source, rel).toMatch(/import \{ safeNextPath \} from "@\/lib\/auth\/next-path";/);
    }
  });

  it("defines the check in one module", () => {
    expect(files.filter(({ source }) => /export function safeNextPath\b/.test(source)).map(({ rel }) => rel)).toEqual([
      "lib/auth/next-path.ts",
    ]);
  });
});
