import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { assertAppUrl, renderEmail, type RenderableEmail } from "../src/index.js";
import { APP, CASES, HOSTILE } from "./reference/cases.js";

const REFERENCE = path.join(import.meta.dirname, "reference");
const SRC = path.join(import.meta.dirname, "../src");
const reference = (file: string) => readFileSync(path.join(REFERENCE, file), "utf-8");

const render = (name: string) => renderEmail(CASES[name].job, CASES[name].tenant, APP);

/**
 * Without the markers React adds for a browser that hydrates. The empty comment between two texts stays, because
 * without it they become one and the space between their letters changes; so do Outlook's conditional comments.
 */
const withoutReactMarkers = (html: string) => html.replace(/<!--(?:\$|\/\$|html|head|body)-->/g, "");

const ENTITIES: Record<string, string> = { "&amp;": "&", "&lt;": "<", "&gt;": ">", "&quot;": '"', "&#x27;": "'" };
const decode = (value: string) => value.replace(/&(?:amp|lt|gt|quot|#x27);/g, (entity) => ENTITIES[entity]);

/** Where each link goes. A <link> React preloads the logo with is not one: the whole-HTML comparison holds it. */
const hrefs = (html: string) => [...html.matchAll(/<a\s[^>]*?href="([^"]*)"/g)].map((match) => decode(match[1]));
/** The words of each link drawn as a button. */
const buttons = (html: string) =>
  [...html.matchAll(/<a\s[^>]*display:inline-block[^>]*>(.*?)<\/a>/gs)].map((match) => decode(match[1].replace(/<!--.*?-->|<[^>]*>/gs, "")));
/** The hidden text a mail client shows beside the subject. */
const preview = (html: string) => decode(/<div style="display:none[^>]*>([^<]*)</.exec(html)?.[1] ?? "");
const count = (html: string, tag: string) => html.match(new RegExp(`<${tag}[\\s>/]`, "g"))?.length ?? 0;

const HOSTILE_CASES = ["notification-es-hostile", "invitation-es-hostile"];

/** The links a job asks for, in the order the email shows them: the button, its written fallback, the footer. */
function expectedLinks(job: RenderableEmail): string[] {
  const app = (url: string) => assertAppUrl(url, APP.appBaseUrl);
  const twice = (url: string) => [app(url), app(url)];
  switch (job.template) {
    case "invitation":
      return twice(job.data.acceptUrl);
    case "password_reset":
      return twice(job.data.resetUrl);
    case "notification": {
      const { actionUrl, unsubscribeUrl, preferencesUrl } = job.data;
      return [...(actionUrl ? twice(actionUrl) : []), ...[unsubscribeUrl, preferencesUrl].flatMap((url) => (url ? [app(url)] : []))];
    }
    default:
      return [];
  }
}

describe("each email against its reference", () => {
  it("has one .html and one .txt per case and nothing else", () => {
    const expected = Object.keys(CASES).flatMap((name) => [`${name}.html`, `${name}.txt`]);
    expect(readdirSync(REFERENCE).filter((file) => file !== "cases.ts").sort()).toEqual(expected.sort());
  });

  describe.each(Object.keys(CASES))("%s", (name) => {
    it("keeps the subject", async () => {
      expect((await render(name)).subject).toBe(CASES[name].subject);
    });

    it("keeps the links, in order", async () => {
      expect(hrefs((await render(name)).html)).toEqual(hrefs(reference(`${name}.html`)));
    });

    it("keeps the button's words and the preview text", async () => {
      const { html } = await render(name);
      const before = reference(`${name}.html`);
      expect(buttons(html)).toEqual(buttons(before));
      expect(preview(before)).not.toBe("");
      expect(preview(html)).toBe(preview(before));
    });

    it("keeps the HTML, React's own markers apart", async () => {
      expect(withoutReactMarkers((await render(name)).html)).toBe(withoutReactMarkers(reference(`${name}.html`)));
    });

    it("keeps the plain text byte for byte", async () => {
      expect((await render(name)).text).toBe(reference(`${name}.txt`));
    });

    it("writes every link of the HTML in the plain text, in the same order", async () => {
      const { html, text } = await render(name);
      let from = 0;
      for (const href of hrefs(html)) {
        const at = text.indexOf(href, from);
        expect(at, `${href} after position ${from}`).toBeGreaterThanOrEqual(0);
        from = at + href.length;
      }
    });

    it("links only where the job's data says", async () => {
      expect(hrefs((await render(name)).html)).toEqual(expectedLinks(CASES[name].job));
    });

    it("returns nothing but the subject, the two bodies and the logo", async () => {
      const email = await render(name);
      const logo = CASES[name].tenant?.logo;
      expect(Object.keys(email).sort()).toEqual(logo ? ["attachments", "html", "subject", "text"] : ["html", "subject", "text"]);
      expect(email.attachments?.map((a) => Object.keys(a).sort())).toEqual(logo ? [["cid", "content", "contentType", "filename"]] : undefined);
    });
  });

  it.each(Object.keys(CASES).filter((name) => !HOSTILE_CASES.includes(name)))("%s: the plain text has no HTML", async (name) => {
    const { text } = await render(name);
    expect(text).not.toContain("<");
    expect(text).not.toMatch(/&(?:[a-z]+|#x?[0-9a-f]+);/i);
  });
});

describe("hostile text stays text", () => {
  it.each([
    { name: "notification-es-hostile", link: "http://acme.localhost:3000/inbox", paragraphs: 4 },
    { name: "invitation-es-hostile", link: "http://acme-corp.localhost:3000/invite/t1", paragraphs: 6 },
  ])("$name adds no element and no link to the HTML", async ({ name, link, paragraphs }) => {
    const { html } = await render(name);
    expect(html).not.toMatch(/<script/i);
    expect(html).not.toMatch(/<a\b[^>]*evil\.example/i);
    expect(hrefs(html)).toEqual([link, link]);
    expect([count(html, "a"), count(html, "h1"), count(html, "p")]).toEqual([2, 1, paragraphs]);
    expect(html).toContain("&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt; &#x27;Ana&#x27; &amp; &quot;Co&quot;");
  });

  it("keeps the characters in the plain text", async () => {
    expect((await render("notification-es-hostile")).text).toContain(`${HOSTILE}\n${HOSTILE}`);
    expect((await render("invitation-es-hostile")).text).toContain(HOSTILE);
  });

  it("a line break in the invitee's name makes no new line in the plain text", async () => {
    const { text } = await render("invitation-es-hostile");
    expect(text).toContain("Bcc: otra@evil.example");
    expect(text.split(/\r\n|[\r\n\u2028\u2029]/).filter((line) => /^\s*(?:Bcc:|https:\/\/evil)/.test(line))).toEqual([]);
  });
});

describe("links come only from the job, through the package's URL helpers", () => {
  it.each([
    ["invitation-es", "acceptUrl"],
    ["password-reset-es", "resetUrl"],
    ["notification-es-full", "actionUrl"],
    ["notification-es-full", "unsubscribeUrl"],
    ["notification-es-full", "preferencesUrl"],
  ])("%s refuses a %s outside the app", async (name, field) => {
    const { job, tenant } = CASES[name];
    const moved = { ...job, data: { ...job.data, [field]: "https://evil.example/x" } } as RenderableEmail;
    await expect(renderEmail(moved, tenant, APP)).rejects.toThrow("outside the app origin");
  });

  const sources = readdirSync(SRC, { recursive: true, encoding: "utf-8" }).filter((file) => /\.tsx?$/.test(file));
  const withoutComments = (code: string) => code.replace(/\/\*[\s\S]*?\*\/|^[ \t]*\/\/.*$/gm, "");
  const source = (file: string) => withoutComments(readFileSync(path.join(SRC, file), "utf-8"));

  it("reads the code after a comment", () => {
    expect(withoutComments("// one\nconst a = 1;\n  // two\n/* three\n four */const b = 2;").trim()).toMatch(/^const a = 1;\s+const b = 2;$/);
    expect(source("templates/components.tsx")).toContain("export function Hr()");
  });

  it("no template nor the renderer writes an address of its own", () => {
    const rendering = sources.filter((file) => file.endsWith(".tsx") || file.startsWith("templates/"));
    expect(rendering).toContain("render.tsx");
    expect(rendering.length).toBeGreaterThan(2);
    // The DOCTYPE names W3C's DTD: it is not a link.
    const DTD = "http://www.w3.org/TR/xhtml1/DTD/xhtml1-transitional.dtd";
    expect(rendering.filter((file) => /https?:\/\//.test(source(file).replaceAll(DTD, "")))).toEqual([]);
  });

  // Only Outlook's conditional comments need raw HTML, one before and one after a button's words: constants
  // written in full, never anything of a job.
  it("raw HTML is two constants in one file", () => {
    const using = sources.filter((file) => /dangerouslySetInnerHTML|__html/.test(source(file)));
    expect(using).toEqual(["templates/components.tsx"]);
    const code = source(using[0]);
    expect(code.match(/dangerouslySetInnerHTML|__html/g)).toHaveLength(4);
    const names = [...code.matchAll(/dangerouslySetInnerHTML=\{\{ __html: ([A-Z_]+) \}\}/g)].map((match) => match[1]);
    expect(names).toEqual(["OUTLOOK_PADDING_LEFT", "OUTLOOK_PADDING_RIGHT"]);
    for (const name of names) expect(code).toMatch(new RegExp(`^const ${name} =\\s*'<!--\\[if mso\\]>[^'\\n]*<!\\[endif\\]-->';$`, "m"));
  });
});
