import { defineConfig } from "vitest/config";

// GitHub Pages serves the site from /MountainScape/.
// Built for GitHub Pages at /MountainScape/; `vite preview` must serve that build at the same base.
export default defineConfig(({ command, isPreview }) => ({
  base: command === "build" || isPreview ? "/MountainScape/" : "/",
  worker: { format: "es" },
  build: { target: "es2022", sourcemap: true },
  test: { environment: "node" },
}));
