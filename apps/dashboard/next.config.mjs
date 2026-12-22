import { fileURLToPath } from 'node:url';

/** @type {import('next').NextConfig} */
const nextConfig = {
  output: 'standalone',
  outputFileTracingRoot: fileURLToPath(new URL('../../', import.meta.url)),
  // Dev only: forward API + SDK calls to the Fastify service. In production Caddy routes
  // /api/* and /sdk/* to it before requests reach Next.
  async rewrites() {
    const api = process.env.API_INTERNAL_URL ?? 'http://localhost:4500';
    return [
      { source: '/api/:path*', destination: `${api}/api/:path*` },
      { source: '/sdk/:path*', destination: `${api}/sdk/:path*` },
    ];
  },
};

export default nextConfig;
