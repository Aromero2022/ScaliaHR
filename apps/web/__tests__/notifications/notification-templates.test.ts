import { describe, expect, it } from "vitest";
import { messages } from "@/lib/i18n/es-MX";
import {
  PreviewTemplate,
  ResetTemplate,
  SaveTemplateDraft,
  TemplateDraftRef,
  templateInputError,
  toPortableTemplates,
  type StoredTemplateVersion,
} from "@/lib/notifications/templates";

/**
 * D66 (Phase 11, PR 5g): what the notice editor sends. Every schema is
 * .strict() and takes only the closed lists of events and locales; the text
 * rules are @scaliahr/email's (the database's CHECKs refuse the same: the
 * integration test notification-templates.test.ts runs one corpus through
 * both). An error names its field and says the rule in Spanish.
 */

const rules = messages.notificationTemplates.errors.rules;
const invalidInput = messages.notificationTemplates.errors.invalidInput;
const DRAFT = { id: "6f1c0a52-8d3e-4b0a-9a7e-1c2d3e4f5a6b", updatedAt: "2026-12-11T01:02:03.456789+00:00" };
const base = { event: "workflow.approved", locale: "es-MX", subject: "Aprobada en {{empresa}}", body: "Revisa {{liga}}", draft: null };

function refusal(input: unknown) {
  const parsed = SaveTemplateDraft.safeParse(input);
  if (parsed.success) throw new Error("accepted");
  return templateInputError(parsed.error);
}

describe("the notice editor's input (D66, PR 5g)", () => {
  it("takes a draft's text, normalized: the subject one line, the body's line breaks \\n", () => {
    const parsed = SaveTemplateDraft.parse({ ...base, subject: "  Aprobada\r\nen {{empresa}} ", body: "\n Hola,\r\n\r\nrevisa {{liga}}\t \n", draft: DRAFT });
    expect(parsed).toEqual({ ...base, subject: "Aprobada en {{empresa}}", body: "Hola,\n\nrevisa {{liga}}", draft: DRAFT });
  });

  it("refuses what the editor never sends: another key, event, locale or draft shape", () => {
    for (const input of [
      { ...base, extra: true },
      { ...base, event: "workflow.deleted" },
      { ...base, event: "Workflow.approved" },
      { ...base, locale: "es" },
      { ...base, locale: "fr-FR" },
      { ...base, draft: { ...DRAFT, version: 3 } },
      { ...base, draft: { id: "not-a-guid", updatedAt: DRAFT.updatedAt } },
      { ...base, draft: { id: DRAFT.id, updatedAt: "yesterday" } },
      { ...base, subject: 42 },
    ]) {
      expect(SaveTemplateDraft.safeParse(input).success, JSON.stringify(input)).toBe(false);
    }
    for (const schema of [TemplateDraftRef, ResetTemplate]) {
      expect(schema.safeParse({ event: "workflow.approved", locale: "es-MX", ...DRAFT, publishedId: DRAFT.id }).success).toBe(false);
    }
    expect(TemplateDraftRef.safeParse({ event: "workflow.approved", locale: "es-MX", ...DRAFT }).success).toBe(true);
    expect(ResetTemplate.safeParse({ event: "workflow.approved", locale: "en-US", publishedId: DRAFT.id }).success).toBe(true);
    expect(PreviewTemplate.safeParse({ event: "workflow.approved", locale: "en-US", subject: "A", body: "B", draft: null }).success).toBe(false);
  });

  it("names the field and the rule a text breaks", () => {
    expect(refusal({ ...base, subject: "Hola {{nombre}}" })).toEqual({ error: rules.subject.unknown_placeholder("{{nombre}}"), field: "subject" });
    // {{liga}} is the body's only.
    expect(refusal({ ...base, subject: "Abre {{liga}}" })).toEqual({ error: rules.subject.unknown_placeholder("{{liga}}"), field: "subject" });
    expect(refusal({ ...base, body: "Hola {{ empresa }}" })).toEqual({ error: rules.body.unknown_placeholder("{{ empresa }}"), field: "body" });
    expect(refusal({ ...base, body: "Hola {{empresa" })).toEqual({ error: rules.body.unknown_placeholder(rules.unknownToken), field: "body" });
    expect(refusal({ ...base, body: "<b>Hola</b>" })).toEqual({ error: rules.body.forbidden_char, field: "body" });
    expect(refusal({ ...base, subject: "Hola <script>" })).toEqual({ error: rules.subject.forbidden_char, field: "subject" });
    expect(refusal({ ...base, body: "Entra a WWW.example.test" })).toEqual({ error: rules.body.link, field: "body" });
    expect(refusal({ ...base, subject: "https://example.test" })).toEqual({ error: rules.subject.link, field: "subject" });
    expect(refusal({ ...base, body: " \r\n \n" })).toEqual({ error: rules.body.empty, field: "body" });
    expect(refusal({ ...base, subject: "\n" })).toEqual({ error: rules.subject.empty, field: "subject" });
    expect(refusal({ ...base, subject: "a".repeat(121) })).toEqual({ error: rules.subject.too_long, field: "subject" });
    expect(refusal({ ...base, body: "a".repeat(2001) })).toEqual({ error: rules.body.too_long, field: "body" });
    // Longer than any text before it is normalized: refused before the rules run.
    expect(refusal({ ...base, body: "a".repeat(8001) })).toEqual({ error: rules.body.too_long, field: "body" });
    expect(refusal({ ...base, subject: "{{empresa}} {{workflow}} {{empresa}}" })).toEqual({ error: rules.subject.too_many_placeholders, field: "subject" });
    expect(refusal({ ...base, body: "{{liga}} ".repeat(9) })).toEqual({ error: rules.body.too_many_placeholders, field: "body" });
    // A wrong type or an unknown key is the form's, not a field's text.
    expect(refusal({ ...base, extra: 1 })).toEqual({ error: invalidInput });
    expect(refusal({ ...base, subject: 42 })).toEqual({ error: invalidInput, field: "subject" });
  });

  it("refuses a control character or a line separator in the body, and makes the subject one line", () => {
    expect(refusal({ ...base, body: "Hola\u0007" })).toEqual({ error: rules.body.forbidden_char, field: "body" });
    expect(refusal({ ...base, body: "Hola\u2028mundo" })).toEqual({ error: rules.body.forbidden_char, field: "body" });
    expect(refusal({ ...base, subject: "Hola\u0007" })).toEqual({ error: rules.subject.forbidden_char, field: "subject" });
    // A line break or a line separator in the subject is not refused: the subject becomes one line (no header injection).
    expect(SaveTemplateDraft.parse({ ...base, subject: "Hola\nBcc: espia@example.test" }).subject).toBe("Hola Bcc: espia@example.test");
    expect(SaveTemplateDraft.parse({ ...base, subject: "Hola\u2029\r\nmundo" }).subject).toBe("Hola mundo");
  });
});

describe("the notice texts' package (D58, D66 PR 5g)", () => {
  it("carries each published text by event and locale, in the catalogue's order, without ids or versions", () => {
    const versions: (StoredTemplateVersion & { id: string; version: number })[] = [
      { id: "a", version: 3, event: "workflow.commented", locale: "en-US", status: "published", subject: "C", body: "c" },
      { id: "b", version: 4, event: "workflow.commented", locale: "en-US", status: "draft", subject: "C2", body: "c2" },
      { id: "c", version: 1, event: "workflow.assigned", locale: "en-US", status: "published", subject: "A-en", body: "a-en" },
      { id: "d", version: 2, event: "workflow.assigned", locale: "es-MX", status: "retired", subject: "old", body: "old" },
      { id: "e", version: 3, event: "workflow.assigned", locale: "es-MX", status: "published", subject: "A-es", body: "a-es" },
    ];
    const portable = toPortableTemplates(versions);
    expect(portable).toEqual([
      { event: "workflow.assigned", locale: "es-MX", subject: "A-es", body: "a-es" },
      { event: "workflow.assigned", locale: "en-US", subject: "A-en", body: "a-en" },
      { event: "workflow.commented", locale: "en-US", subject: "C", body: "c" },
    ]);
    for (const entry of portable) expect(Object.keys(entry).sort()).toEqual(["body", "event", "locale", "subject"]);
    expect(toPortableTemplates([])).toEqual([]);
  });
});
