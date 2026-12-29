// Phase 10's closing check (the user's decision of 2026-12-04): a virtual
// screen reader (@guidepup/virtual-screen-reader) in the app's real DOM, on
// the production image the e2e runs against. Its browser bundle is added to
// every page as an init script (Playwright's, which the app's CSP does not
// govern); the test then moves it as a reader's user would (next item, next
// heading, next landmark) while Tab, Enter, Esc and typing go through the
// real keyboard, and the reader follows the focus. Each step is written to a
// transcript with what the reader said after it, live regions included
// («polite: …»). The transcripts go to the artifacts, where the e2e's secret
// scan reads them (scripts/e2e-accounts.mjs scan), and once the walk passed
// the same text is compared with scripts/a11y/transcripts in the repository:
// a difference fails the walk's test (save()). The phrases are the library's (English roles and states), so the tests' exact
// strings go with the pinned version in package.json.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { expect, type Locator, type Page } from "@playwright/test";
import type { Virtual } from "@guidepup/virtual-screen-reader";
import { artifactsDir } from "./env";
import { withStableMoments } from "./transcript-dates";

type Command = keyof Virtual["commands"];
/** What the init script and start() leave on the page's window. */
type ReaderWindow = { __scaliaVirtualReader?: new () => Virtual; __scaliaLector?: { reader: Virtual; heard: number } };
/** What watchOrder() leaves on the page's window while it watches. */
type OrderWindow = { __scaliaOrden?: { events: string[]; observer: MutationObserver } };

/** scripts/a11y/transcripts, five folders up from this one. */
export const REPO_TRANSCRIPTS = path.join(__dirname, "..", "..", "..", "..", "..", "scripts", "a11y", "transcripts");

/** How to bring the repository's transcripts up to date (RUNBOOK, «Transcripciones del lector de pantalla»). */
const UPDATE_HINT = "read the difference and, if it is meant, run the e2e with UPDATE_A11Y_TRANSCRIPTS=1 on a database just reset";

let source: string | null = null;

/**
 * The browser bundle as a classic script: its one `export { … }` becomes a
 * global, inside a function so the bundle's own names stay out of window.
 */
function readerSource(): string {
  if (source) return source;
  const file = createRequire(__filename).resolve("@guidepup/virtual-screen-reader/browser.js");
  const bundle = readFileSync(file, "utf-8");
  const exports = [...bundle.matchAll(/export\s*\{([^}]*)\};?/g)];
  if (exports.length !== 1) throw new Error(`the virtual reader's bundle has ${exports.length} export lists; this loader expects one`);
  const [statement] = exports;
  const names = Object.fromEntries(
    statement[1].split(",").map((pair) => {
      const [local, exported] = pair.trim().split(/\s+as\s+/);
      return [exported ?? local, local];
    }),
  );
  if (!names.Virtual) throw new Error("the virtual reader's bundle does not export Virtual");
  const body = bundle.slice(0, statement.index) + bundle.slice(statement.index + statement[0].length);
  source = `(() => {\n${body}\nglobalThis.__scaliaVirtualReader = ${names.Virtual};\n})();`;
  return source;
}

/** Adds the reader to every page this one opens from now on; call it before the first goto. */
export async function installVirtualReader(page: Page): Promise<void> {
  await page.addInitScript({ content: readerSource() });
}

/** One step of the transcript: what was done, and what the reader said after it. */
export type Step = { step: string; said: string[] };

/** A phrase with nothing in it: blank, or a live region's prefix with no text («polite: »). */
const EMPTY = /^\s*$|^(polite|assertive):\s*$/;
/** A button or link phrase without its name: the role alone, or the role and then a comma with nothing before the next one. */
const NAMELESS = /^(button|link)(\s*$|,\s*(,|$))/;

/** A move of the reader's cursor: next or previous item, a quick navigation command, or activating the item. */
type Move = "next" | "previous" | "act" | Command;

export class VirtualReader {
  private readonly steps: Step[] = [];

  constructor(
    private readonly page: Page,
    readonly name: string,
  ) {}

  /** Starts the reader on the whole page (a new document needs a new start). */
  async start(where: string): Promise<string[]> {
    await this.page.evaluate(async () => {
      const w = window as unknown as ReaderWindow;
      if (!w.__scaliaVirtualReader) throw new Error("the virtual reader is not on this page: installVirtualReader() before goto");
      await w.__scaliaLector?.reader.stop();
      const reader = new w.__scaliaVirtualReader();
      await reader.start({ container: document.body });
      w.__scaliaLector = { reader, heard: 0 };
    });
    return this.take(`lector iniciado en ${where}`);
  }

  /** What the reader said since the last step, recorded under `step`. */
  async take(step: string): Promise<string[]> {
    const said = await this.page.evaluate(async () => {
      const state = (window as unknown as ReaderWindow).__scaliaLector;
      if (!state) throw new Error("the virtual reader is not running on this page");
      // The reader announces a focus or a live region a microtask after it; a task later it has.
      await new Promise((resolve) => setTimeout(resolve, 0));
      const log = await state.reader.spokenPhraseLog();
      const fresh = log.slice(state.heard);
      state.heard = log.length;
      // The library says a password field's value; NVDA says «protegido», and no password goes to a transcript.
      const secrets = new Set([...document.querySelectorAll<HTMLInputElement>('input[type="password"]')].map((i) => i.value).filter(Boolean));
      return secrets.size ? fresh.map((phrase) => phrase.split(", ").map((part) => (secrets.has(part) ? "protegido" : part)).join(", ")) : fresh;
    });
    this.steps.push({ step, said });
    return said;
  }

  /** Moves the reader in the page; fails there when the reader is not running on it. */
  private async move(move: Move): Promise<void> {
    await this.page.evaluate(async (move) => {
      const state = (window as unknown as ReaderWindow).__scaliaLector;
      if (!state) throw new Error("the virtual reader is not running on this page");
      if (move === "next" || move === "previous" || move === "act") await state.reader[move]();
      else await state.reader.perform(move);
    }, move);
  }

  /** The reader's next item (NVDA's down arrow in browse mode). */
  async next(): Promise<string[]> {
    await this.move("next");
    return this.take("siguiente elemento");
  }

  /** The reader's previous item (NVDA's up arrow in browse mode). */
  async previous(): Promise<string[]> {
    await this.move("previous");
    return this.take("elemento anterior");
  }

  /** A quick navigation command: next heading, next landmark and so on. */
  async perform(command: Command, step: string): Promise<string[]> {
    await this.move(command);
    return this.take(step);
  }

  /** Activates the item under the reader's cursor (Enter or Space in browse mode). */
  async act(): Promise<string[]> {
    await this.move("act");
    return this.take("activar");
  }

  /**
   * Activates a link that loads a new document (not a client-side navigation):
   * the click goes out in a later task, so this evaluate returns before the
   * page goes away; `loaded` waits for the new one. A new document needs a new
   * start().
   */
  async follow(loaded: () => Promise<void>): Promise<void> {
    await this.page.evaluate(() => {
      const state = (window as unknown as ReaderWindow).__scaliaLector;
      if (!state) throw new Error("the virtual reader is not running on this page");
      // A rejection here is an unhandled one in the page, which the tests read (watchPage).
      setTimeout(() => void state.reader.act(), 0);
    });
    this.steps.push({ step: "activar (carga una página nueva)", said: [] });
    await loaded();
  }

  /**
   * NVDA's Enter on an edit field in browse mode: focus mode on the field under
   * the cursor, which takes the focus. The reader's act() clicks it and the
   * field did not take the focus, so the field is focused directly.
   */
  async focusMode(field: Locator): Promise<string[]> {
    await field.focus();
    return this.take("Enter: modo de foco en el campo");
  }

  /** Real typing, into whatever has the focus. */
  async type(text: string, settled: () => Promise<void>): Promise<string[]> {
    await this.page.keyboard.type(text);
    await settled();
    return this.take(`escribe «${text}»`);
  }

  /** A real key, on whatever has the focus; the reader follows the focus. */
  async press(key: string): Promise<string[]> {
    await this.page.keyboard.press(key);
    return this.take(key);
  }

  /** Next item until a phrase matches; fails after `limit` items. Returns the matching phrase. */
  async nextUntil(match: RegExp, limit = 400): Promise<string> {
    for (let i = 0; i < limit; i++) {
      const phrase = (await this.next()).find((p) => match.test(p));
      if (phrase) return phrase;
    }
    throw new Error(`${this.name}: ${limit} items without ${match}; the last ones: ${this.phrases().slice(-5).join(" | ")}`);
  }

  /** Every phrase so far, in order. */
  phrases(): string[] {
    return this.steps.flatMap((s) => s.said);
  }

  /** A mark in the transcript, for saidSince(). */
  mark(): number {
    return this.steps.length;
  }

  /** Every phrase of the steps after a mark, in order. */
  saidSince(mark: number): string[] {
    if (!Number.isInteger(mark) || mark < 0 || mark > this.steps.length) throw new Error(`${this.name}: ${mark} is not a mark of this transcript`);
    return this.steps.slice(mark).flatMap((s) => s.said);
  }

  /** The transcript as text: each step, then what was said after it, indented; the moments that change by themselves, as markers. */
  transcript(): string {
    const lines = [`# Transcripción del lector de pantalla virtual: ${this.name}`, ""];
    for (const { step, said } of this.steps) {
      lines.push(`» ${step}`, ...(said.length ? said.map((p) => `  ${p}`) : ["  (nada)"]));
    }
    return withStableMoments(this.name, `${lines.join("\n")}\n`);
  }

  /**
   * Writes the transcript to the artifacts. When the walk passed, the repository's transcript must be this same text:
   * a difference fails the test, so a change of what the reader says is seen in the pull request that makes it. With
   * UPDATE_A11Y_TRANSCRIPTS=1 the repository's file is written instead of compared.
   */
  save(passed: boolean): void {
    const text = this.transcript();
    const artifacts = path.join(artifactsDir(), "a11y", "transcripts");
    mkdirSync(artifacts, { recursive: true });
    writeFileSync(path.join(artifacts, `${this.name}.txt`), text);
    if (!passed) return;
    const committed = path.join(REPO_TRANSCRIPTS, `${this.name}.txt`);
    if (process.env.UPDATE_A11Y_TRANSCRIPTS === "1") {
      writeFileSync(committed, text);
      return;
    }
    expect(text, `scripts/a11y/transcripts/${this.name}.txt is not what the reader says now: ${UPDATE_HINT}`).toBe(existsSync(committed) ? readFileSync(committed, "utf8") : "");
  }

  /**
   * What holds on every screen: the reader said something, no empty
   * announcement, no button or link without a name, and nothing said twice
   * by one step.
   */
  expectClean(): void {
    expect(this.phrases().length, `${this.name}: the reader said nothing`).toBeGreaterThan(0);
    for (const { step, said } of this.steps) {
      for (const phrase of said) {
        expect(phrase, `${this.name}, «${step}»: an empty announcement`).not.toMatch(EMPTY);
        expect(phrase, `${this.name}, «${step}»: a button or link without a name`).not.toMatch(NAMELESS);
      }
      const twice = said.filter((phrase, i) => said.indexOf(phrase) !== i);
      expect(twice, `${this.name}, «${step}»: said twice`).toEqual([]);
    }
  }
}

/**
 * The order of two changes in the page, read by a MutationObserver from now
 * on: «cambió» when `leaving` leaves the DOM, «aviso» when a toast with
 * `toast` arrives. Call the function it returns to stop and read them.
 */
export async function watchOrder(page: Page, leaving: Locator, toast: string): Promise<() => Promise<string[]>> {
  const target = await leaving.elementHandle();
  if (!target) throw new Error("watchOrder: the element that must leave is not on the page");
  try {
    await page.evaluate(
      ([target, toast]) => {
        const events: string[] = [];
        const observer = new MutationObserver((records) => {
          for (const record of records) {
            for (const node of record.removedNodes) if (node === target || node.contains(target)) events.push("cambió");
            for (const node of record.addedNodes) {
              if (node instanceof Element && (node.matches("[data-toast]") || node.querySelector("[data-toast]")) && node.textContent?.includes(toast)) {
                events.push("aviso");
              }
            }
          }
        });
        observer.observe(document.body, { childList: true, subtree: true });
        (window as unknown as OrderWindow).__scaliaOrden = { events, observer };
      },
      [target, toast] as const,
    );
  } finally {
    await target.dispose();
  }
  return () =>
    page.evaluate(() => {
      const w = window as unknown as OrderWindow;
      const watching = w.__scaliaOrden;
      if (!watching) throw new Error("watchOrder: the observer is gone (did the page reload?)");
      watching.observer.disconnect();
      delete w.__scaliaOrden;
      return watching.events;
    });
}
