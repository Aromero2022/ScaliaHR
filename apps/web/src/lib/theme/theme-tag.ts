// D18 (Phase 11, PR 7c): the cache tag of a tenant's published theme. Its own
// module, without imports: «Tema»'s Server Actions revalidate it, and the
// client component that calls them must not reach get-tenant-theme.ts
// (theme-style.test.ts follows every import of a "use client" module).
export function tenantThemeTag(tenantId: string): string {
  return `tenant:${tenantId}:theme`;
}
