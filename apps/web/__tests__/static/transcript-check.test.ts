// D44 (Phase 11): the repository's screen reader transcripts cannot go stale unseen. The e2e's walks compare each one
// (transcript-check.ts, tried here on files of its own), and every committed file has a walk that saves it.
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { settleTranscript } from "../e2e/support/transcript-check";

const LOCAL = { NODE_ENV: "test" } as const;
const UPDATE = { NODE_ENV: "test", UPDATE_A11Y_TRANSCRIPTS: "1" } as const;
const SAID = "# x\n\n» siguiente título\n  heading, Tema, level 1\n";

let folder = "";
let file = "";
beforeEach(() => {
  folder = mkdtempSync(path.join(tmpdir(), "transcript-"));
  file = path.join(folder, "x.txt");
});
afterEach(() => rmSync(folder, { recursive: true }));

describe("a walk's transcript against the repository's", () => {
  it("the same text passes", () => {
    writeFileSync(file, SAID);
    expect(() => settleTranscript(file, SAID, true, LOCAL)).not.toThrow();
  });

  it.each([
    ["a role that changed", SAID.replace("heading", "paragraph"), /line 4:\n {2}repository: {3}heading, Tema, level 1\n {2}now: {10}paragraph, Tema, level 1/],
    ["a line more", `${SAID}  end\n`, /line 5:\n {2}repository: \n {2}now: {10}end/],
    ["a line less", SAID.replace("  heading, Tema, level 1\n", ""), /5 lines, now 4\)/],
    ["an end cut off", SAID.slice(0, -1), /line 5:\n {2}repository: \n {2}now: {8}\(end\)/],
  ])("%s fails, says where and leaves the file", (_what, now, message) => {
    writeFileSync(file, SAID);
    expect(() => settleTranscript(file, now, true, LOCAL)).toThrow(message);
    expect(readFileSync(file, "utf8")).toBe(SAID);
  });

  it("a transcript that is not in the repository fails", () => {
    expect(() => settleTranscript(file, SAID, true, LOCAL)).toThrow("x.txt is not in the repository");
    expect(readdirSync(folder)).toEqual([]);
  });

  it("a walk that failed neither compares nor writes", () => {
    writeFileSync(file, "old\n");
    for (const env of [LOCAL, UPDATE]) expect(() => settleTranscript(file, SAID, false, env)).not.toThrow();
    expect(readFileSync(file, "utf8")).toBe("old\n");
  });

  it("UPDATE_A11Y_TRANSCRIPTS=1 writes it, and no other value does", () => {
    writeFileSync(file, "old\n");
    expect(() => settleTranscript(file, SAID, true, { ...LOCAL, UPDATE_A11Y_TRANSCRIPTS: "0" })).toThrow();
    settleTranscript(file, SAID, true, UPDATE);
    expect(readFileSync(file, "utf8")).toBe(SAID);
  });

  it("CI never writes one", () => {
    writeFileSync(file, "old\n");
    expect(() => settleTranscript(file, SAID, true, { ...UPDATE, CI: "true" })).toThrow("in CI");
    expect(readFileSync(file, "utf8")).toBe("old\n");
  });
});

describe("the committed transcripts", () => {
  it("are the ones the e2e's walks save, no more and no fewer", () => {
    const e2e = path.join(__dirname, "..", "e2e");
    const saved = readdirSync(e2e)
      .filter((spec) => spec.endsWith(".spec.ts"))
      .map((spec) => readFileSync(path.join(e2e, spec), "utf8"))
      .filter((source) => source.includes("reader.save(passed)"))
      .flatMap((source) => [...source.matchAll(/(?:await walk|new VirtualReader)\(page, (?:"([^"]+)"|`([^`]+)`)/g)].map((match) => match[1] ?? match[2] ?? ""))
      .flatMap((name) => (name === "navegacion-${width}" ? ["navegacion-360", "navegacion-768", "navegacion-1280"] : [name]));
    const committed = readdirSync(path.join(__dirname, "..", "..", "..", "..", "scripts", "a11y", "transcripts"));
    expect(committed.sort()).toEqual(saved.map((name) => `${name}.txt`).sort());
  });
});
