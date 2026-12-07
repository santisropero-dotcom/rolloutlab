import path from "node:path";
import { fileURLToPath } from "node:url";

// The container image builds a self-contained server (`.next/standalone`).
// Local `next dev` / `next start` keep the default output.
const standalone = process.env.ROLLOUTLAB_WEB_STANDALONE === "1";

/** @type {import('next').NextConfig} */
const nextConfig = {
  reactStrictMode: true,
  ...(standalone && {
    output: "standalone",
    // Trace workspace packages (`@rolloutlab/*`) from the monorepo root.
    outputFileTracingRoot: path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../.."),
  }),
};

export default nextConfig;
