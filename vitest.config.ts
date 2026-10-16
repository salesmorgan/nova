import { defineConfig } from "vitest/config";
import path from "node:path";

export default defineConfig({
  test: {
    environment: "node",
  },
  resolve: {
    alias: {
      "@nova/core": path.resolve(__dirname, "./packages/core/src/index.ts"),
      "@nova/diagnostics": path.resolve(__dirname, "./packages/diagnostics/src/index.ts"),
      "@nova/project-model": path.resolve(__dirname, "./packages/project-model/src/index.ts"),
      "@nova/language": path.resolve(__dirname, "./packages/language/src/index.ts"),
      "@nova/web-engine": path.resolve(__dirname, "./packages/web-engine/src/index.ts"),
      "@nova/cli": path.resolve(__dirname, "./packages/cli/src/index.ts"),
    },
  },
});
