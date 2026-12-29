// D44 (Phase 11): what a walk that ended does with the repository's transcript. No Playwright here: vitest runs it too.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

/**
 * After a walk that passed, `file` must hold this same `text`: a difference throws, naming the first line that
 * changed, so what the reader says never changes unseen. With `UPDATE_A11Y_TRANSCRIPTS=1` the file is written
 * instead, never in CI. A walk that failed neither compares nor writes: it keeps its own error.
 */
export function settleTranscript(file: string, text: string, passed: boolean, env: NodeJS.ProcessEnv = process.env): void {
  if (!passed) return;
  if (env.UPDATE_A11Y_TRANSCRIPTS === "1") {
    if (env.CI) throw new Error("UPDATE_A11Y_TRANSCRIPTS=1 in CI: it would write the transcripts instead of comparing them");
    writeFileSync(file, text);
    return;
  }
  const name = `scripts/a11y/transcripts/${path.basename(file)}`;
  if (!existsSync(file)) throw new Error(`${name} is not in the repository. ${HOW_TO_UPDATE}`);
  const committed = readFileSync(file, "utf8");
  if (committed === text) return;
  const was = committed.split("\n");
  const now = text.split("\n");
  const at = now.findIndex((line, index) => line !== was[index]);
  const line = at === -1 ? now.length : at;
  throw new Error(
    `${name} is not what the reader says now (${was.length} lines, now ${now.length}). First difference, line ${line + 1}:\n` +
      `  repository: ${was[line] ?? "(end)"}\n  now:        ${now[line] ?? "(end)"}\n` +
      `The whole text is in the artifacts, a11y/transcripts. ${HOW_TO_UPDATE}`,
  );
}

const HOW_TO_UPDATE = "If the change is meant, regenerate it: docs/RUNBOOK.md, 12.3.";
