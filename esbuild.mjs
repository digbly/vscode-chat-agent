import { existsSync } from "node:fs";
import esbuild from "esbuild";

const watch = process.argv.includes("--watch");
const production = process.argv.includes("--production");

// `.env` is for development only, so a release never picks up a local endpoint.
// Shell variables take precedence over it.
if (!production && existsSync(".env")) {
  process.loadEnvFile(".env");
}

/** Validate the URL with the runtime's own rules so a bad value fails the build. */
async function resolveApiBaseUrl() {
  const raw = (process.env.DIGBLY_API_BASE_URL ?? "").trim();
  if (!raw) {
    // Let the bundled module below fall back to its own default.
    delete process.env.DIGBLY_API_BASE_URL;
  }
  const { outputFiles } = await esbuild.build({
    entryPoints: ["src/core/config.ts"],
    bundle: true,
    format: "esm",
    write: false,
  });
  const source = Buffer.from(outputFiles[0].contents).toString("base64");
  const { normalizeApiBaseUrl } = await import(`data:text/javascript;base64,${source}`);
  return normalizeApiBaseUrl(raw);
}

const apiBaseUrl = await resolveApiBaseUrl();
console.log(`[esbuild] API base URL: ${apiBaseUrl}`);

/** @type {import("esbuild").BuildOptions} */
const common = {
  bundle: true,
  sourcemap: !production,
  minify: production,
  logLevel: "info",
  define: {
    "process.env.NODE_ENV": JSON.stringify(production ? "production" : "development"),
  },
};

/** @type {import("esbuild").BuildOptions[]} */
const builds = [
  {
    ...common,
    entryPoints: ["src/extension.ts"],
    outfile: "dist/extension.js",
    platform: "node",
    format: "cjs",
    target: "node20",
    external: ["vscode"],
    define: {
      ...common.define,
      "process.env.DIGBLY_API_BASE_URL": JSON.stringify(apiBaseUrl),
    },
  },
  {
    ...common,
    entryPoints: ["src/webview/main.tsx"],
    outfile: "dist/webview.js",
    platform: "browser",
    format: "iife",
    target: "es2022",
    jsx: "automatic",
  },
];

if (watch) {
  const contexts = await Promise.all(builds.map((options) => esbuild.context(options)));
  await Promise.all(contexts.map((context) => context.watch()));
  console.log("[esbuild] watching extension and webview sources");
} else {
  await Promise.all(builds.map((options) => esbuild.build(options)));
}
