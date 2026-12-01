import { defineConfig, loadEnv, type Plugin } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";

// The release this build is (from the vX.Y.Z tag: release.yml passes it to
// Dockerfile.api). Local builds are 0.0.0-dev.
const version = (process.env.SPECTRON_VERSION || "0.0.0-dev").replace(/^v/, "");
if (!/^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/.test(version))
  throw new Error(`SPECTRON_VERSION must look like 1.2.3 or v1.2.3, not "${process.env.SPECTRON_VERSION}".`);

// /version.json is what an open tab polls to learn that a newer build is
// deployed (see src/hooks/use-app-version.ts). It sits outside /assets, so the
// server sends it with Cache-Control: no-cache.
function versionFile(): Plugin {
  return {
    name: "spectron-version-file",
    apply: "build",
    generateBundle() {
      this.emitFile({
        type: "asset",
        fileName: "version.json",
        source: `${JSON.stringify({ version })}\n`,
      });
    },
  };
}

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, "../..", "");
  return {
    plugins: [react(), tailwindcss(), versionFile()],
    define: {
      __SPECTRON_VERSION__: JSON.stringify(version),
      __SPECTRON_LOCAL_BUILD__: JSON.stringify(!process.env.SPECTRON_VERSION),
    },
    server: {
      port:
        Number(new URL(env.APP_URL || "http://localhost:5173").port) || 5173,
      strictPort: true,
      proxy: {
        "/api/flow/events": { target: `http://127.0.0.1:${env.API_PORT || 3001}`, ws: true },
        "/api": { target: `http://127.0.0.1:${env.API_PORT || 3001}` },
        // The CLI installer (`pnpm --filter @spectron/cli build` first).
        // Only /cli, /cli/… and /cli?…, not /clients. Matched against the raw URL.
        "^/cli(?:[/?]|$)": { target: `http://127.0.0.1:${env.API_PORT || 3001}` },
        // OAuth discovery for MCP clients is served by the API at the site root.
        "^/\\.well-known/(oauth-authorization-server|oauth-protected-resource|openid-configuration)": {
          target: `http://127.0.0.1:${env.API_PORT || 3001}`,
        },
      },
    },
  };
});
