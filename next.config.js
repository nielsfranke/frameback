const createNextIntlPlugin = require('next-intl/plugin')
const withNextIntl = createNextIntlPlugin('./src/i18n/request.ts')

/** @type {import('next').NextConfig} */
const nextConfig = {
  poweredByHeader: false,
  // Keep Server Actions body limit conservative; TUS uploads use the Pages API route.
  experimental: {
    serverActions: {
      bodySizeLimit: '10mb'
    }
  },

  // Security headers are set in src/proxy.ts (nonce-based CSP)
  // Static asset headers below cover paths that bypass proxy
  async headers() {
    const staticSecurityHeaders = [
      { key: 'X-Content-Type-Options', value: 'nosniff' },
      { key: 'X-Frame-Options', value: 'DENY' },
      { key: 'Referrer-Policy', value: 'same-origin' },
    ]
    return [
      {
        source: '/:file(favicon\\.ico|icon\\.svg|manifest\\.json|robots\\.txt)',
        headers: staticSecurityHeaders,
      },
      {
        source: '/sw.js',
        headers: [
          ...staticSecurityHeaders,
          { key: 'Cache-Control', value: 'no-cache, no-store, must-revalidate' },
          { key: 'Content-Security-Policy', value: "default-src 'self'; script-src 'self'" },
        ],
      },
      {
        source: '/:dir(brand|icons)/:path*',
        headers: staticSecurityHeaders,
      },
    ]
  }
}

module.exports = withNextIntl(nextConfig)
