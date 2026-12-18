import path from "node:path";
import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  output: "standalone",
  outputFileTracingRoot: path.join(__dirname, "../.."),
  transpilePackages: ["@scaliahr/shared", "@scaliahr/email", "@scaliahr/storage"],
  // pg-boss stays a plain Node dependency of the server (lib/email, D20).
  serverExternalPackages: ["pg-boss"],
  // `next dev` on tenant subdomains such as acme-corp.localhost:3000 (D21).
  allowedDevOrigins: ["*.localhost"],
  // D29: no source maps in the browser build; stack traces stay on the server.
  productionBrowserSourceMaps: false,

  // D65 (Phase 11, PR 4c): a Server Action's body may reach 2 MB (Next's default is 1 MB), so the
  // Picklist Center's CSV import, limited to 1 MB (1,048,576 bytes) of file plus the form's own bytes,
  // answers a file just over its limit with its own message instead of Next's. Every other action
  // still bounds its own input with zod.
  experimental: {
    serverActions: { bodySizeLimit: "2mb" },
  },

  // tsconfig.json points some @scaliahr/email subpaths at their sources, which
  // import their siblings as ".js" (NodeNext): resolve those to the ".ts" file.
  webpack(config) {
    config.resolve.extensionAlias = { ...config.resolve.extensionAlias, ".js": [".ts", ".tsx", ".js"] };
    return config;
  },

  // D62 (Phase 11, PR 1): the Admin Center is a hub, and every administration
  // screen lives under /admin-center. The old route answers with a permanent
  // redirect (308; its query, such as ?page=, goes along); redirects run before the
  // middleware, which then asks for AAL2, and the layout for admin_center.access.
  async redirects() {
    return [{ source: "/admin/arco", destination: "/admin-center/arco", permanent: true }];
  },

  async headers() {
    return [
      {
        source: "/(.*)",
        // Content-Security-Policy comes from the middleware with a per-request nonce (D29).
        headers: [
          {
            key: "Strict-Transport-Security",
            value: "max-age=63072000; includeSubDomains; preload",
          },
          {
            key: "X-Frame-Options",
            value: "DENY",
          },
          {
            key: "X-Content-Type-Options",
            value: "nosniff",
          },
          {
            key: "Referrer-Policy",
            value: "strict-origin-when-cross-origin",
          },
          {
            key: "Permissions-Policy",
            value:
              "camera=(), microphone=(), geolocation=(), payment=(), usb=(), bluetooth=()",
          },
        ],
      },
      {
        // D59 (PR 4): the unsubscribe link's token is in the URL. It is never
        // sent as a Referer, never cached and never indexed. After the
        // catch-all, so its Referrer-Policy wins.
        source: "/unsubscribe/:path*",
        headers: [
          { key: "Referrer-Policy", value: "no-referrer" },
          { key: "Cache-Control", value: "no-store" },
          { key: "X-Robots-Tag", value: "noindex, nofollow" },
        ],
      },
    ];
  },
};

export default nextConfig;
