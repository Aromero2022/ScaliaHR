import { describe, expect, it } from "vitest";
import {
  BODY_PLACEHOLDERS,
  EmailJobSchema,
  fillNotificationTemplate,
  FORMAT_CHARS,
  NOTIFICATION_EVENTS,
  NotificationTemplateBody,
  NotificationTemplateSubject,
  PLATFORM_TEMPLATES,
  requestLink,
  SUBJECT_PLACEHOLDERS,
  TEMPLATE_LIMITS,
  TEMPLATE_LOCALES,
  templateLocaleOf,
  tenantUrl,
  WORKFLOW_FALLBACK,
} from "../src/index.js";

// D66 (Phase 11, PR 5g): the rules of a tenant's notice text and how it is filled.
// The CHECKs of public.notification_templates are checked against these schemas
// in apps/web/__tests__/integration/notification-templates.test.ts.

const APP = "http://localhost:3000";
const REQUEST = "a0000000-0000-4000-8000-000000000001";
const LINK = requestLink(APP, "acme-corp", REQUEST);
const VALUES = { companyName: "Acme", workflowName: "Cambio de puesto", link: LINK };

function reason(schema: typeof NotificationTemplateSubject, raw: string): string | null {
  const parsed = schema.safeParse(raw);
  return parsed.success ? null : (parsed.error.issues[0]?.message ?? "?");
}

describe("the platform's texts", () => {
  it("are the worker's texts of D59, unchanged, so a tenant that edits nothing gets the same emails", () => {
    // The literal the worker sent before PR 5g (apps/worker/src/notifications.ts, TEXTS).
    const before = {
      es: {
        "workflow.assigned": { title: "Tienes una solicitud por aprobar", body: "Una solicitud de workflow espera tu aprobación." },
        "workflow.contributor": { title: "Te invitaron a opinar en una solicitud", body: "Puedes comentar una solicitud de workflow." },
        "workflow.cc": { title: "Se aprobó un paso de una solicitud", body: "Se aprobó un paso de una solicitud de workflow en la que estás con copia." },
        "workflow.approved": { title: "Tu solicitud fue aprobada", body: "Tu solicitud de workflow fue aprobada." },
        "workflow.rejected": { title: "Tu solicitud fue rechazada", body: "Tu solicitud de workflow fue rechazada." },
        "workflow.sent_back": { title: "Tu solicitud fue devuelta", body: "Tu solicitud de workflow fue devuelta para que la revises." },
        "workflow.cancelled": { title: "Se canceló una solicitud", body: "Se canceló una solicitud de workflow que esperaba tu aprobación." },
        "workflow.commented": { title: "Hay un comentario en tu solicitud", body: "Alguien comentó tu solicitud de workflow." },
      },
      en: {
        "workflow.assigned": { title: "You have a request to approve", body: "A workflow request is waiting for your approval." },
        "workflow.contributor": { title: "You were asked for input on a request", body: "You can comment on a workflow request." },
        "workflow.cc": { title: "A step of a request was approved", body: "A step was approved on a workflow request you are copied on." },
        "workflow.approved": { title: "Your request was approved", body: "Your workflow request was approved." },
        "workflow.rejected": { title: "Your request was rejected", body: "Your workflow request was rejected." },
        "workflow.sent_back": { title: "Your request was sent back", body: "Your workflow request was sent back for you to review." },
        "workflow.cancelled": { title: "A request was cancelled", body: "A workflow request that was waiting for your approval was cancelled." },
        "workflow.commented": { title: "There is a comment on your request", body: "Someone commented on your workflow request." },
      },
    } as const;
    for (const [worker, locale] of [["es", "es-MX"], ["en", "en-US"]] as const) {
      for (const event of NOTIFICATION_EVENTS) {
        const platform = PLATFORM_TEMPLATES[locale][event];
        expect(fillNotificationTemplate(platform, VALUES, locale)).toEqual(before[worker][event]);
        expect(NotificationTemplateSubject.parse(platform.subject)).toBe(platform.subject);
        expect(NotificationTemplateBody.parse(platform.body)).toBe(platform.body);
      }
    }
    expect(Object.keys(PLATFORM_TEMPLATES)).toEqual([...TEMPLATE_LOCALES]);
  });

  it("maps the worker's language to a template locale, es-MX by default", () => {
    expect(templateLocaleOf("en")).toBe("en-US");
    expect(templateLocaleOf("es")).toBe("es-MX");
    expect(templateLocaleOf("es-ES")).toBe("es-MX");
    expect(templateLocaleOf(null)).toBe("es-MX");
  });
});

describe("the rules of a tenant's text", () => {
  it("accepts plain text with the known placeholders", () => {
    expect(reason(NotificationTemplateSubject, "{{workflow}} espera tu aprobación en {{empresa}}")).toBeNull();
    expect(reason(NotificationTemplateBody, "Hola.\n\nRevisa {{workflow}}: {{liga}}")).toBeNull();
    expect(reason(NotificationTemplateBody, "a { b } c {{{empresa}}}")).toBeNull();
    expect(SUBJECT_PLACEHOLDERS).toEqual(["empresa", "workflow"]);
    expect(BODY_PLACEHOLDERS).toEqual(["empresa", "workflow", "liga"]);
  });

  it("makes the subject one line (no header injection) and normalizes the body's line breaks", () => {
    expect(NotificationTemplateSubject.parse("  Aviso\r\nBcc: alguien\n ")).toBe("Aviso Bcc: alguien");
    expect(NotificationTemplateSubject.parse("a\u2028b\tc\u00a0d")).toBe("a b c d");
    expect(NotificationTemplateBody.parse("\n  Uno\r\ndos\rtres\tcuatro  \n\n")).toBe("Uno\ndos\ntres cuatro");
  });

  it.each([
    ["subject", "", "empty"],
    ["subject", " \n\t ", "empty"],
    ["body", "\n\n", "empty"],
    ["subject", "x".repeat(121), "too_long"],
    ["body", "x".repeat(2001), "too_long"],
    ["subject", "😀".repeat(61), "too_long"],
    ["body", "😀".repeat(1001), "too_long"],
    ["subject", "<b>Hola</b>", "forbidden_char"],
    ["body", "a > b", "forbidden_char"],
    ["body", "uno\u0085dos", "forbidden_char"],
    ["body", "uno\u2028dos", "forbidden_char"],
    ["body", "uno\u0000dos", "forbidden_char"],
    ["body", "Entra a https://evil.test", "link"],
    ["body", "Entra a WWW.evil.test", "link"],
    ["subject", "Aviso \u202Eetneserp", "forbidden_char"],
    ["body", "w\u200Bww.evil", "forbidden_char"],
    ["body", "uno\uFEFFdos", "forbidden_char"],
    ["subject", "Hola\u00ADadiós", "forbidden_char"],
    ["subject", "Hola \u{E0041}\u{E0042}", "forbidden_char"],
    ["body", "Confirma tu nómina en miportal-rh.com/login", "link"],
    ["body", "Escribe a rh@acme.mx", "link"],
    ["subject", "Entra a x.co", "link"],
    ["body", "Visita acmé.com", "link"],
    ["body", "Abre {{empresa}}.mx", "link"],
    ["subject", "Hola.Adiós", "link"],
    ["subject", "{{liga}}", "unknown_placeholder"],
    ["body", "{{nombre}}", "unknown_placeholder"],
    ["body", "{{ empresa }}", "unknown_placeholder"],
    ["body", "sobra }}", "unknown_placeholder"],
    ["subject", "{{empresa}}{{empresa}}{{workflow}}", "too_many_placeholders"],
    ["body", "{{liga}}".repeat(9), "too_many_placeholders"],
  ] as const)("refuses the %s %j (%s)", (part, raw, expected) => {
    const schema = part === "subject" ? NotificationTemplateSubject : NotificationTemplateBody;
    expect(reason(schema, raw)).toBe(expected);
  });

  it("takes prose with dots: a sentence's dot is followed by a space or a line break", () => {
    for (const text of ["Hola. Adiós", "Por ejemplo, p. ej. esto", "En 1.5 días", "Acme S.A. de C.V.", "Fin.\nOtra línea", "e.g. this", "Ph.D. Pérez", "Espera…Gracias"]) {
      expect(reason(NotificationTemplateBody, text), text).toBeNull();
    }
  });

  it("lists as format characters exactly Unicode's Cf, so the database's CHECK refuses the same ones", () => {
    const listed = new RegExp(`[${FORMAT_CHARS}]`, "u");
    const cf = /\p{Cf}/u;
    const differ: string[] = [];
    for (let cp = 0; cp <= 0x10ffff; cp++) {
      if (cp >= 0xd800 && cp <= 0xdfff) continue;
      const char = String.fromCodePoint(cp);
      if (listed.test(char) !== cf.test(char)) differ.push(cp.toString(16));
    }
    expect(differ).toEqual([]);
  });

  it("counts UTF-16 units, as the email contract and the database do", () => {
    expect(reason(NotificationTemplateSubject, "😀".repeat(60))).toBeNull();
    expect(reason(NotificationTemplateBody, "x".repeat(2000))).toBeNull();
    expect(reason(NotificationTemplateBody, "😀".repeat(1000))).toBeNull();
  });

  it("names the placeholder it does not know", () => {
    const parsed = NotificationTemplateBody.safeParse("Hola {{nombre}}");
    expect(parsed.success).toBe(false);
    expect(parsed.error?.issues[0]).toMatchObject({ message: "unknown_placeholder", params: { reason: "unknown_placeholder", token: "{{nombre}}" } });
  });
});

describe("filling a template (the worker and the preview)", () => {
  it("fills the three placeholders, the link only from the platform's base URL", () => {
    const filled = fillNotificationTemplate(
      { subject: "{{workflow}} en {{empresa}}", body: "Revisa {{workflow}}.\n\nÁbrela: {{liga}}" },
      VALUES,
      "es-MX",
    );
    expect(filled).toEqual({
      title: "Cambio de puesto en Acme",
      body: `Revisa Cambio de puesto.\n\nÁbrela: http://acme-corp.localhost:3000/inbox/${REQUEST}`,
    });
  });

  it("never reads a filled-in name as a placeholder", () => {
    const filled = fillNotificationTemplate({ subject: "{{empresa}}", body: "{{empresa}} {{workflow}}" }, { ...VALUES, companyName: "{{liga}}", workflowName: "{{empresa}}" }, "es-MX");
    expect(filled).toEqual({ title: "{{liga}}", body: "{{liga}} {{empresa}}" });
  });

  it("keeps the subject one line whatever the names hold, and cuts long names", () => {
    const filled = fillNotificationTemplate(
      { subject: "{{empresa}} {{workflow}}", body: "{{workflow}}" },
      { ...VALUES, companyName: "Acme\r\nBcc: x@evil.test", workflowName: `W\u2028${"y".repeat(300)}` },
      "es-MX",
    );
    expect(filled.title).not.toMatch(/[\r\n\u2028]/);
    expect(filled.title.startsWith("Acme Bcc: x@evil.test W ")).toBe(true);
    expect(filled.body).toHaveLength(TEMPLATE_LIMITS.valueMax);
    expect(filled.body.endsWith("…")).toBe(true);
  });

  it("drops format characters from the names it fills in", () => {
    const filled = fillNotificationTemplate(
      { subject: "{{empresa}}: {{workflow}}", body: "x" },
      { ...VALUES, companyName: "Ac\u200Bme", workflowName: "\u202ECambio\u{E0041}" },
      "es-MX",
    );
    expect(filled.title).toBe("Ac me: Cambio");
  });

  it("names the request generically when the notice has none", () => {
    expect(fillNotificationTemplate({ subject: "{{workflow}}", body: "x" }, { ...VALUES, workflowName: null }, "es-MX").title).toBe(WORKFLOW_FALLBACK["es-MX"]);
    expect(fillNotificationTemplate({ subject: "{{workflow}}", body: "x" }, { ...VALUES, workflowName: " " }, "en-US").title).toBe(WORKFLOW_FALLBACK["en-US"]);
  });

  it("never splits a surrogate pair when it cuts", () => {
    const { title } = fillNotificationTemplate({ subject: "{{empresa}}{{workflow}}", body: "x" }, { ...VALUES, companyName: "😀".repeat(100), workflowName: "😀".repeat(100) }, "es-MX");
    expect(title.length).toBeLessThanOrEqual(TEMPLATE_LIMITS.titleMax);
    expect(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(title)).toBe(false);
    expect(title).toMatch(/^[😀…]+$/u);
  });

  it("fits the email contract in the worst case the rules allow", () => {
    const { subjectMax, bodyMax, bodyTokensMax, subjectTokensMax, linkMax, valueMax, noticeReserve } = TEMPLATE_LIMITS;
    expect(bodyMax + bodyTokensMax * (linkMax - "{{liga}}".length) + noticeReserve).toBeLessThanOrEqual(5000);
    const link = `http://acme-corp.localhost:3000/inbox/${"a".repeat(linkMax - 38)}`;
    expect(link).toHaveLength(linkMax);
    const body = `${"{{liga}}".repeat(bodyTokensMax)}${"x".repeat(bodyMax - bodyTokensMax * 8)}`;
    const subject = `${"{{empresa}}".repeat(subjectTokensMax)}${"x".repeat(subjectMax - subjectTokensMax * 11)}`;
    expect(NotificationTemplateBody.parse(body)).toHaveLength(bodyMax);
    expect(NotificationTemplateSubject.parse(subject)).toHaveLength(subjectMax);
    const filled = fillNotificationTemplate({ subject, body }, { companyName: "c".repeat(500), workflowName: "w".repeat(500), link }, "es-MX");
    const notice = `\n\nFecha del aviso: ${"d".repeat(noticeReserve - 20)}.`;
    expect(notice.length).toBeLessThanOrEqual(noticeReserve);
    expect(valueMax).toBeLessThanOrEqual(linkMax);
    const job = EmailJobSchema.safeParse({
      tenantId: REQUEST,
      to: "a@b.test",
      template: "notification",
      data: { title: filled.title, body: `${filled.body}${notice}` },
    });
    expect(job.success).toBe(true);
    expect(filled.title).toHaveLength(TEMPLATE_LIMITS.titleMax);
  });

  it("refuses a link longer than its limit", () => {
    expect(() => fillNotificationTemplate({ subject: "s", body: "b" }, { ...VALUES, link: `http://x.test/${"a".repeat(400)}` }, "es-MX")).toThrow();
  });
});

describe("the request link", () => {
  it("is the request's page on the tenant's subdomain, or the inbox", () => {
    expect(LINK).toBe(`http://acme-corp.localhost:3000/inbox/${REQUEST}`);
    expect(requestLink(APP, "acme-corp", null)).toBe("http://acme-corp.localhost:3000/inbox");
  });

  it("appends nothing but a request id to the path", () => {
    expect(() => requestLink(APP, "acme-corp", "../admin-center")).toThrow();
    expect(() => tenantUrl(APP, "acme-corp", "/inbox/x?y=1")).toThrow();
    expect(() => requestLink(APP, "evil.test/x", REQUEST)).toThrow();
  });
});
