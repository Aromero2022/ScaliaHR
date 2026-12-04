import { readFileSync } from "node:fs";
import path from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

vi.mock("next/link", () => ({
  default: ({ href, children, ...rest }: { href: string; children: React.ReactNode }) => createElement("a", { href, ...rest }, children),
}));

import { EmployeesTable, type EmployeeListRow } from "@/app/(protected)/employees/employees-table";

/**
 * D43, D60 (#107, option a): the employee list is a client component that
 * gets only each row's data, so the inline RSC payload carries the data once
 * and not the markup of its cells. It must stay a client component, and what
 * it renders is what the page rendered before: the link only where the person
 * may open the profile, the empty mark for missing values, and the empty
 * message instead of a table. The e2e (payload.spec.ts) checks the payload of
 * the production image.
 */
const row = (over: Partial<EmployeeListRow> = {}): EmployeeListRow => ({
  id: "6f1c2b9e-0000-4000-8000-000000000001",
  firstName: "Ana",
  lastName: "Pérez",
  email: "ana.perez@example.com",
  employeeId: "E-001",
  status: "ACTIVE",
  job: "Analista",
  department: "Finanzas",
  canView: true,
  ...over,
});
const render = (rows: EmployeeListRow[], empty = "Sin empleados") => renderToStaticMarkup(createElement(EmployeesTable, { rows, empty }));

describe("the employee list (D43)", () => {
  it("is a client component", () => {
    const source = readFileSync(path.join(__dirname, "../../src/app/(protected)/employees/employees-table.tsx"), "utf8");
    expect(source.startsWith('"use client";')).toBe(true);
  });

  it("links the profile only where the person may open it", () => {
    const html = render([row(), row({ id: "6f1c2b9e-0000-4000-8000-000000000002", firstName: "Luis", canView: false })]);
    expect(html.match(/href="\/employees\//g)).toHaveLength(1);
    expect(html).toContain('href="/employees/6f1c2b9e-0000-4000-8000-000000000001"');
    expect(html).not.toContain('href="/employees/6f1c2b9e-0000-4000-8000-000000000002"');
    expect(html).toContain("Luis Pérez");
  });

  it("shows the job, the department and the number, or the empty mark when there is none", () => {
    const full = render([row()]);
    for (const text of ["Analista", "Finanzas", "E-001", "AP", "ana.perez@example.com"]) expect(full).toContain(text);
    // The three cells end in the empty mark right after their card label.
    expect(render([row({ job: null, department: null, employeeId: null })]).match(/>—</g)).toHaveLength(3);
    expect(full).not.toContain(">—<");
  });

  it("shows the empty message instead of a table when there are no rows", () => {
    const html = render([], "No se encontró a esa persona.");
    expect(html).toContain("No se encontró a esa persona.");
    expect(html).not.toContain('role="table"');
  });
});
