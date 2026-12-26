import type { NextConfig } from "next";

const extraRemotePatterns: NonNullable<NextConfig["images"]>["remotePatterns"] = [];

if (process.env.R2_PUBLIC_URL) {
  try {
    const r2Host = new URL(process.env.R2_PUBLIC_URL).hostname;
    if (r2Host && !r2Host.endsWith(".r2.dev")) {
      extraRemotePatterns.push({
        protocol: "https",
        hostname: r2Host,
        pathname: "/**",
      });
    }
  } catch {
    // Ignore malformed R2_PUBLIC_URL during build
  }
}

const nextConfig: NextConfig = {
  images: {
    remotePatterns: [
      {
        protocol: "https",
        hostname: "*.r2.dev",
        pathname: "/**",
      },
      {
        protocol: "https",
        hostname: "res.cloudinary.com",
        pathname: "/**",
      },
      {
        protocol: "https",
        hostname: "*.supabase.co",
        pathname: "/**",
      },
      {
        protocol: "https",
        hostname: "images.unsplash.com",
        pathname: "/**",
      },
      {
        protocol: "https",
        hostname: "flagcdn.com",
        pathname: "/**",
      },
      ...extraRemotePatterns,
    ],
  },
};

export default nextConfig;
