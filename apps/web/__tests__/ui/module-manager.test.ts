import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

vi.mock("@/app/(protected)/admin-center/modules/actions", () => ({ setModuleAction: vi.fn() }));

import ModuleManager from "@/components/module-manager";
import { ToastProvider } from "@/components/ui/toast";
import { enumLabel, messages } from "@/lib/i18n/es-MX";
import { TENANT_MODULES, type TenantModule } from "@/lib/tenant/module-flags";
import type { ModuleView } from "@/lib/tenant/modules-view";

/**
 * D64 (Phase 11, PR 3b): what «Módulos activos» renders for each level of
 * admin.manage_modules. With view alone the list is read-only: the same
 * states and notes, no switch. With edit, a switch only where the guard would
 * allow it, and the guard's own text where a module must wait for another.
 * The page's 404 without either level is __tests__/admin-center/tools.test.ts;
 * can() for each level against the database is module-actions.test.ts.
 */
const p = messages.modulesPage;

const view = (module: TenantModule, over: Partial<ModuleView> = {}): ModuleView => ({
  module,
  name: enumLabel("tenant_module", module),
  state: "active",
  licensed: true,
  enabled: true,
  base: module === "ec",
  blockedBy: [],
  neededBy: [],
  ...over,
});

const MODULES: ModuleView[] = [
  view("ec"),
  view("pmgm", { neededBy: ["sdm"] }),
  view("sdm"),
  view("onb", { state: "inactive", enabled: false, blockedBy: ["rcm"] }),
  view("tih", { state: "inactive", enabled: false }),
  view("lms", { state: "unlicensed", licensed: false, enabled: false }),
  view("rcm", { state: "unlicensed", licensed: false, enabled: false }),
];
const screens = Object.fromEntries(TENANT_MODULES.map((m) => [m, []])) as unknown as Record<TenantModule, string[]>;

const render = (canEdit: boolean) =>
  renderToStaticMarkup(
    createElement(ToastProvider, null, createElement(ModuleManager, { initialModules: MODULES, loadError: null, canEdit, screens })),
  );

describe("«Módulos activos» by level (D64)", () => {
  it("with view alone shows every module and its state, says it is read-only and offers no switch", () => {
    const html = render(false);
    expect(html).toContain(p.viewOnly);
    for (const m of MODULES) expect(html).toContain(m.name);
    expect(html).toContain(p.states.unlicensed);
    expect(html).toContain(p.base);
    expect(html).not.toMatch(/<button[^>]*>[^<]*(Activar|Desactivar) /);
  });

  it("with edit offers a switch only where the guard allows it, and the guard's text where a module waits", () => {
    const html = render(true);
    expect(html).not.toContain(p.viewOnly);
    // sdm on: it can go off. tih licensed and off, with nothing missing: it can go on.
    expect(html).toContain(p.deactivate(view("sdm").name));
    expect(html).toContain(p.activate(view("tih").name));
    // EC (base), lms and rcm (no license), pmgm (sdm needs it) and onb (rcm missing) have none.
    for (const m of ["ec", "lms", "rcm", "pmgm", "onb"] as const) {
      expect(html).not.toContain(p.activate(view(m).name));
      expect(html).not.toContain(p.deactivate(view(m).name));
    }
    expect(html).toContain(p.contactProvider);
    expect(html).toContain(p.errors["module.required_by_active"](view("sdm").name));
    expect(html).toContain(p.errors["module.requires_inactive"](enumLabel("tenant_module", "rcm")));
  });
});
