import { defineConfig } from "vitest/config";
import path from "node:path";

export default defineConfig({
  test: {
    environment: "node",
    // The browser tests are Playwright's, not Vitest's.
    exclude: ["**/node_modules/**", "**/dist/**", "e2e/**"],
    fileParallelism: false,
  },
  resolve: {
    alias: {
      "@nova/core": path.resolve(__dirname, "./packages/core/src/index.ts"),
      "@nova/diagnostics": path.resolve(__dirname, "./packages/diagnostics/src/index.ts"),
      "@nova/motion": path.resolve(__dirname, "./packages/motion/src/index.ts"),
      "@nova/media": path.resolve(__dirname, "./packages/media/src/index.ts"),
      "@nova/assets": path.resolve(__dirname, "./packages/assets/src/index.ts"),
      "@nova/bundler": path.resolve(__dirname, "./packages/bundler/src/index.ts"),
      "@nova/project-model": path.resolve(__dirname, "./packages/project-model/src/index.ts"),
      "@nova/language": path.resolve(__dirname, "./packages/language/src/index.ts"),
      "@nova/testing": path.resolve(__dirname, "./packages/testing/src/index.ts"),
      "@nova/web-engine": path.resolve(__dirname, "./packages/web-engine/src/index.ts"),
      "@nova/cli": path.resolve(__dirname, "./packages/cli/src/index.ts"),
      "@nova/plugins": path.resolve(__dirname, "./packages/plugins/src/index.ts"),
      "@nova/metrics": path.resolve(__dirname, "./packages/metrics/src/index.ts"),
      // The Rust kernel's Node loader (CJS; aliases to the package root so
      // its package.json `main` applies).
      "@nova/language-kernel-rs": path.resolve(__dirname, "./packages/language-kernel-rs/index.js"),
    },
  },
});
