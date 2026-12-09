import type { NextConfig } from "next";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
const ownEnv = resolve(process.cwd(), "../../.env");
if (existsSync(ownEnv)) process.loadEnvFile(ownEnv);
const config: NextConfig = {
  outputFileTracingRoot: resolve(process.cwd(), "../.."),
  outputFileTracingIncludes: { "/*": ["../../package.json", "../../packages/contracts/*.json", "../../artifacts/bge-cloudflare-compatibility.json"] },
  outputFileTracingExcludes: { "/*": ["../../.env", "../../services/rag/.env", "../../artifacts/invitations/**", "./.next/lock"] },
  transpilePackages: ["@research/contracts"],
  serverExternalPackages: ["pg", "chromadb", "@neondatabase/serverless"],
  experimental: { agentUpgrade: "security" },
  async headers() { return [{ source: "/:path*", headers: [
    { key: "Referrer-Policy", value: "no-referrer" },
    { key: "X-Content-Type-Options", value: "nosniff" },
    { key: "Cache-Control", value: "no-store" }
  ] }, { source: "/corpus-assets/:path*", headers: [
    { key: "Cache-Control", value: "public, max-age=31536000, immutable" },
    { key: "X-Content-Type-Options", value: "nosniff" }
  ] }]; }
};
export default config;
