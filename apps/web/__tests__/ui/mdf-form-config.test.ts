// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * D66 (Phase 11, PR 5e): a record's form in «Gestionar datos» under the
 * tenant's published configuration: the fields in its order, with its labels
 * and its required; a hidden field is not in the form and is sent as the
 * record has it, so hiding it never clears it. And the «Sin evento» mark of
 * an inactive reason without its event (PR 5c).
 */

const updateMdfRecordAction = vi.fn();
vi.mock("@/app/(protected)/admin-center/manage-data/actions", () => ({
  createMdfRecordAction: vi.fn(),
  updateMdfRecordAction: (...a: unknown[]) => updateMdfRecordAction(...a),
}));

import { RecordDialog } from "@/components/mdf-form";
import { MdfStatusBadges } from "@/components/mdf-list";
import { baseConfig, type ObjectConfig } from "@/lib/mdf/config";
import { messages } from "@/lib/i18n/es-MX";
import type { MdfRecordView } from "@/lib/mdf/admin-view";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLElement;
let root: Root;

const RECORD: MdfRecordView = {
  id: "11111111-1111-1111-1111-111111111111",
  code: "MTY",
  labels: { "es-MX": "Monterrey" },
  status: "active",
  effectiveStart: "2020-01-01",
  effectiveEnd: null,
  current: true,
  updatedAt: "2026-12-01 10:00:00.123456+00",
  noEvent: false,
  fields: { address: "Av. Constitución 100", city: null, state: "Nuevo León", country: "MX", postal_code: "64000", timezone: "America/Monterrey" },
};

function configured(changes: Record<string, Partial<ObjectConfig["fields"][string]>>): ObjectConfig {
  const base = baseConfig("location");
  const fields = { ...base.fields };
  for (const [code, change] of Object.entries(changes)) fields[code] = { ...fields[code], ...change };
  return { ...base, version: 4, fields };
}

async function open(config: ObjectConfig) {
  await act(async () =>
    root.render(
      createElement(RecordDialog, {
        open: true,
        object: "location",
        record: RECORD,
        options: { references: {}, picklists: { country: [{ code: "MX", label: "México", start: "1900-01-01", end: null }] }, config, workflows: [] },
        today: "2026-12-10",
        onClose: () => {},
        onSaved: () => {},
        onLost: () => {},
      }),
    ),
  );
}

const fieldNames = () => [...container.querySelectorAll<HTMLInputElement | HTMLSelectElement>("[name^='fields.']")].map((el) => el.name);
const control = (name: string) => container.querySelector<HTMLInputElement | HTMLSelectElement>(`[name='${name}']`)!;
const labelOf = (name: string) => container.querySelector(`label[for='${control(name).id}']`)?.textContent ?? "";

beforeAll(() => {
  const proto = HTMLDialogElement.prototype as HTMLDialogElement & { showModal: () => void; close: () => void };
  proto.showModal = vi.fn(function (this: HTMLDialogElement) {
    this.setAttribute("open", "");
  });
  proto.close = vi.fn(function (this: HTMLDialogElement) {
    this.removeAttribute("open");
  });
});

beforeEach(() => {
  vi.clearAllMocks();
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe("a record's form under the published configuration (D66, PR 5e)", () => {
  it("with none published: every field, in the platform's order, with the platform's labels and rules", async () => {
    await open(baseConfig("location"));
    expect(fieldNames()).toEqual(["fields.address", "fields.city", "fields.state", "fields.country", "fields.postal_code", "fields.timezone"]);
    expect(control("fields.city").required).toBe(false);
    expect(control("fields.country").required).toBe(true);
  });

  it("follows the configured order and labels, asks for a required field, and keeps a hidden one's value when saving", async () => {
    updateMdfRecordAction.mockResolvedValue({ success: true, data: { changed: true, record: RECORD } });
    await open(configured({ city: { sortOrder: 1, required: true, labelEs: "Municipio" }, address: { visible: false } }));
    expect(fieldNames()).toEqual(["fields.city", "fields.state", "fields.country", "fields.postal_code", "fields.timezone"]);
    expect(labelOf("fields.city")).toContain("Municipio");
    expect(control("fields.city").required).toBe(true);

    (control("fields.city") as HTMLInputElement).value = "Monterrey";
    await act(async () => container.querySelector("form")!.requestSubmit());
    expect(updateMdfRecordAction).toHaveBeenCalledTimes(1);
    const sent = updateMdfRecordAction.mock.calls[0][0] as { fields: Record<string, string | null> };
    // Not in the form, sent as the record has it: hiding a field never clears it.
    expect(sent.fields.address).toBe("Av. Constitución 100");
    expect(sent.fields.city).toBe("Monterrey");
  });
});

describe("the «Sin evento» mark (D66, PR 5c)", () => {
  it("shows on an inactive reason without its event, beside its status", async () => {
    await act(async () =>
      root.render(createElement(MdfStatusBadges, { record: { ...RECORD, status: "inactive", current: false, noEvent: true }, inUse: false })),
    );
    expect(container.textContent).toBe(`${messages.mdf.statuses.inactive}${messages.mdf.noEventBadge}`);
  });

  it("does not show on any other record", async () => {
    await act(async () => root.render(createElement(MdfStatusBadges, { record: { ...RECORD, status: "inactive", current: false }, inUse: false })));
    expect(container.textContent).toBe(messages.mdf.statuses.inactive);
  });
});
