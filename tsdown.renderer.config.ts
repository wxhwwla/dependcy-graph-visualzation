import { defineConfig } from "tsdown";

export default defineConfig({
  entry: {
    "module-graph": "src/renderer/module-graph.ts",
  },
  outDir: "artifacts/renderer",
  format: ["iife"],
  platform: "browser",
  target: "es2022",
  globalName: "DepgraphRenderer",
  minify: true,
  sourcemap: false,
  dts: false,
  clean: true,
});
