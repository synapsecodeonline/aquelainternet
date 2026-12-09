/** @type {import('next').NextConfig} */
const nextConfig = {
  output: "standalone",
  experimental: {
    instrumentationHook: true,
  },
  allowedDevOrigins: ["unforcible-maryellen-bairnish.ngrok-free.dev"],
};

export default nextConfig;
