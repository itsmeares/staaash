import { sourceCoverage } from "../../test-coverage";
import path from "node:path";
import tailwindcss from "@tailwindcss/vite";
import { tanstackRouter } from "@tanstack/router-plugin/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite-plus";
import { shippedMigrationsDefine } from "../../packages/db/shipped-migrations";
import { demoBuild } from "./dev/ui/demo-build";

const API_PORT = Number(process.env.STAAASH_API_PORT ?? 3001);
const UI_CACHE_DIR = path.resolve(
  __dirname,
  "node_modules/.vite-ui",
  process.env.STAAASH_UI_TEST_PORT ?? "dev",
);

// Share pages are app routes; everything else under /s/<token>/ is bytes from
// the server.
const SHARE_PAGE = /^\/s\/[^/]+(\/f\/[^/]+|\/files\/[^/]+)?\/?(\?.*)?$/;

function setDevelopmentDefaults() {
  process.env.AUTH_SECRET ??= "test-placeholder-secret";
  process.env.DATABASE_URL ??=
    "postgresql://staaash:staaash@localhost:5432/staaash";
}

export default defineConfig(async ({ command, mode }) => {
  const ui = mode === "ui";
  if (!ui) setDevelopmentDefaults();
  if (ui && command !== "serve" && !process.env.STAAASH_UI_TEST_PORT)
    throw new Error(
      "UI preview mode is for development and its tests. Use the normal build for releases.",
    );
  return {
    cacheDir: ui ? UI_CACHE_DIR : undefined,
    plugins: [
      ...(ui ? [(await import("./dev/ui/plugin")).uiPreview()] : []),
      demoBuild(),
      tanstackRouter({
        target: "react",
        autoCodeSplitting: true,
        routesDirectory: "src/routes",
        generatedRouteTree: "src/routeTree.gen.ts",
      }),
      react(),
      tailwindcss(),
    ],
    server: {
      port: 3000,
      proxy: {
        "/api": { target: `http://localhost:${API_PORT}`, ws: true },
        "/auth/device-callback": { target: `http://localhost:${API_PORT}` },
        "/mcp": { target: `http://localhost:${API_PORT}` },
        "/office-editor/": { target: `http://localhost:${API_PORT}` },
        "/s/": {
          target: `http://localhost:${API_PORT}`,
          bypass: (request) =>
            request.method === "GET" && SHARE_PAGE.test(request.url ?? "")
              ? "/index.html"
              : undefined,
        },
      },
      ...(ui && { port: 3002, proxy: undefined }),
    },
    build: ui
      ? {
          outDir: path.join(UI_CACHE_DIR, "dist"),
          rolldownOptions: { input: ["index.html", "dev/ui/index.html"] },
        }
      : { outDir: "dist/client" },
    // The server bundles everything but pg, which loads at runtime with require.
    pack: {
      entry: [
        "server/main.ts",
        "server/prepare-database.ts",
        "server/two-step-off.ts",
      ],
      noExternal: (id) => !/^pg(\/|$)/.test(id),
      outDir: "dist/server",
      format: "esm",
      platform: "node",
      clean: true,
      // The server compiles @staaash/db from source (tsconfig paths).
      define: shippedMigrationsDefine,
    },
    run: {
      tasks: {
        test: {
          command: "vp test run",
          dependsOn: [{ task: "build", from: "dependencies" }],
          cache: false,
        },
      },
    },
    test: {
      coverage: sourceCoverage(["server/**/*.ts"]),
      environment: "node",
      setupFiles: ["./vitest.setup.ts"],
      // Route tests import whole route groups, and with files running in
      // parallel on a busy CPU the first import can pass the 5 s default.
      testTimeout: 15_000,
      include: ["server/**/*.test.ts"],
      exclude: [
        "**/node_modules/**",
        "**/.git/**",
        "server/**/*.postgres.test.ts",
      ],
    },
    // Found on the first upload, it would reload the page in the middle of it.
    optimizeDeps: { include: ["hash-wasm"] },
    resolve: {
      alias: {
        "@": path.resolve(__dirname),
      },
    },
  };
});
