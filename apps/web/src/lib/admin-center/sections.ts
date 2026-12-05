// D61 (Phase 11, PR 1): the hub's sections, in the order it shows them. A
// module of its own, with no imports, so the hub's client component takes it
// without the registry (tools.ts, with each tool's permission, and zod), which
// stays on the server.
export const ADMIN_SECTIONS = ["plataforma", "seguridad", "proteccion-datos", "workflows", "notificaciones"] as const;
export type AdminSection = (typeof ADMIN_SECTIONS)[number];
