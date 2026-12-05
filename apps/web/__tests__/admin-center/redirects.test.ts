import { describe, expect, it } from "vitest";
import nextConfig from "../../next.config";
import { ADMIN_TOOLS } from "@/lib/admin-center/tools";

// D61 (Phase 11, PR 1): every administration screen that lived outside
// /admin-center keeps its old route as a permanent redirect (308) to its tool,
// with the query along. The e2e (`admin-center-hub.spec.ts`) follows the
// redirect in the browser; this checks each one in the configuration.
const OLD_ROUTES: Record<string, string> = {
  "/admin/arco": "/admin-center/arco",
};

describe("the old administration routes (D61, PR 1)", () => {
  it("redirect permanently, each to its tool in the registry", async () => {
    const redirects = (await nextConfig.redirects?.()) ?? [];
    expect(redirects.map(({ source, destination }) => [source, destination])).toEqual(Object.entries(OLD_ROUTES));
    for (const redirect of redirects) {
      expect(redirect, redirect.source).toMatchObject({ permanent: true });
      expect("statusCode" in redirect, redirect.source).toBe(false);
      expect(ADMIN_TOOLS.map((tool) => tool.href), redirect.source).toContain(redirect.destination);
    }
  });
});
