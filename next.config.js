/** @type {import('next').NextConfig} */
const nextConfig = {
  reactStrictMode: true,
  env: {
    /* Identifies the build, so pages served from the offline cache can tell when the server has moved on */
    BUILD_ID: process.env.VERCEL_GIT_COMMIT_SHA || String(Date.now()),
  },
  cacheComponents: true,
  experimental: {
    authInterrupts: true,
  },
  async redirects() {
    return [
      {
        source: "/",
        destination: "/transactions",
        permanent: true,
      },
    ];
  },
};

module.exports = nextConfig;
