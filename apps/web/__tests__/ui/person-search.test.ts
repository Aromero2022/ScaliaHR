import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import PersonSearch from "@/components/person-search";

/**
 * D66 (Phase 11, PR 5f): the person search can say it is required and, once
 * refused, that it is invalid and why (the reassignment's dialog). Without
 * those props it renders as before, for every other dialog that uses it. The
 * keyboard flow and axe are admin-workflows-stalled.spec.ts.
 */
const combobox = (markup: string) => markup.match(/<input[^>]*role="combobox"[^>]*>/)?.[0] ?? "";

describe("PersonSearch (D66, PR 5f)", () => {
  it("is required, invalid and described by the refusal when asked", () => {
    const input = combobox(
      renderToStaticMarkup(
        createElement(PersonSearch, { name: "to_user_id", label: "Quién aprueba ahora", required: true, invalid: true, describedBy: "refusal" }),
      ),
    );
    expect(input).toContain('aria-label="Quién aprueba ahora"');
    expect(input).toContain('aria-required="true"');
    expect(input).toContain('aria-invalid="true"');
    expect(input).toContain('aria-describedby="refusal"');
  });

  it("renders as before without those props", () => {
    const input = combobox(renderToStaticMarkup(createElement(PersonSearch, { name: "to_user_id", label: "Buscar persona" })));
    expect(input).toContain('aria-label="Buscar persona"');
    expect(input).not.toContain("aria-required");
    expect(input).not.toContain("aria-invalid");
    expect(input).not.toContain("aria-describedby");
  });
});
