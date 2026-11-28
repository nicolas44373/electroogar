/** @type {import('next').NextConfig} */
const nextConfig = {
  reactStrictMode: true,
  experimental: {
    // El SDK de Anthropic se carga tal cual desde node_modules: el empaquetador de
    // Next 14.0 rompe una de sus expresiones regulares al procesarlo.
    serverComponentsExternalPackages: ['@anthropic-ai/sdk'],
  },
};

export default nextConfig;
