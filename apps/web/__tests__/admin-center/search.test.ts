import { describe, expect, it } from "vitest";
import { matchTools } from "@/lib/admin-center/search";
import { ADMIN_TOOLS } from "@/lib/admin-center/tools";

/** D62 (Phase 11, PR 1): «Buscar herramientas», by name and synonyms, without accents or capitals. */

const ids = (query: string) => matchTools(ADMIN_TOOLS, query).map((tool) => tool.id);

describe("matchTools (D62)", () => {
  it("lists every tool, in the registry's order, for an empty or blank search", () => {
    expect(ids("")).toEqual(ADMIN_TOOLS.map((tool) => tool.id));
    expect(ids("   ")).toEqual(ADMIN_TOOLS.map((tool) => tool.id));
  });

  it("matches the name without accents or capitals", () => {
    expect(ids("LIMITES")).toEqual(["rate-limits"]);
    // D68 (PR 6b-3): «Configuración del sistema» is retired; nothing answers to its name.
    expect(ids("configuracion del sistema")).toEqual([]);
    // D68 (PR 6e-1): «Cuentas de usuario» also holds the temporary password, and names the sign-in.
    expect(ids("CONTRASEÑA E INICIO")).toEqual(["login-policy", "user-accounts"]);
    expect(ids("CONTRASEÑA TEMPORAL")).toEqual(["user-accounts"]);
    expect(ids("auditoría")).toContain("audit-log");
  });

  it("matches a synonym", () => {
    expect(ids("privacidad")).toEqual(["arco"]);
    expect(ids("flujos de aprobacion")).toEqual(["workflows"]);
    expect(ids("BITACORA")).toEqual(["audit-log"]);
    // D63 (PR 2b): the three RBP tools share the synonym.
    expect(ids("rbp")).toEqual(["manage-roles", "manage-groups", "user-permissions"]);
    // D68 (PR 6a): the zone and the language live in «Configuración de la empresa», not in «Configuración del sistema».
    expect(ids("zona horaria")).toEqual(["company-settings"]);
    expect(ids("IDIOMA")).toEqual(["company-settings"]);
    // D68 (PR 6b-3): the password rules and MFA live in «Contraseña e inicio de sesión».
    expect(ids("politica de contrasenas")).toEqual(["login-policy"]);
    expect(ids("mfa")).toEqual(["login-policy"]);
  });

  it("puts a name that starts with the search before one that only contains it, and both before a synonym", () => {
    const tools = [
      { id: "c", name: "Otra cosa", synonyms: ["avisos"] },
      { id: "b", name: "Mis avisos", synonyms: [] },
      { id: "a", name: "Avisos de la empresa", synonyms: [] },
    ];
    expect(matchTools(tools, "avisos").map((tool) => tool.id)).toEqual(["a", "b", "c"]);
  });

  it("matches several words spread over the name and the synonyms", () => {
    expect(ids("roles accesos")).toEqual(["manage-roles"]);
  });

  it("returns nothing when no word matches", () => {
    expect(ids("nómina")).toEqual([]);
    expect(ids("roles nómina")).toEqual([]);
  });

  it("treats the search as text, never as a pattern", () => {
    expect(ids(".*")).toEqual([]);
    expect(ids("(")).toEqual([]);
  });
});
