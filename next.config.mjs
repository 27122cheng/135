/** @type {import('next').NextConfig} */
const nextConfig = {
  experimental: {
    // instrumentation.ts registers the process-level guards (unhandled
    // rejections logged instead of killing the server, a memory line every
    // ten minutes) — see that file for why a self-hosted process needs them.
    instrumentationHook: true,
  },
  // 安全標頭 — no framing by other sites (clickjacking a settings page), no
  // MIME sniffing, no full URLs leaked in Referer, no powerful browser APIs
  // this site never uses. Kept short so nothing the pages need is blocked.
  async headers() {
    return [
      {
        source: "/:path*",
        headers: [
          { key: "X-Frame-Options", value: "DENY" },
          { key: "Content-Security-Policy", value: "frame-ancestors 'none'" },
          { key: "X-Content-Type-Options", value: "nosniff" },
          { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
          { key: "Permissions-Policy", value: "camera=(), microphone=(), geolocation=(), payment=()" },
        ],
      },
    ];
  },
  poweredByHeader: false,
};

export default nextConfig;
