import { defineConfig } from "tsdown";

export default defineConfig({
  entry: {
    "host/dsh/client": "src/host/dsh/client-entry.ts",
  },
  outDir: "dist",
  format: ["iife"],
  globalName: "DepgraphClientEntry",
  platform: "browser",
  target: "es2022",
  external: ["react"],
  minify: false,
  sourcemap: true,
  outputOptions: {
    globals: {
      react: "require('react')",
    },
  },
  dts: false,
  clean: false,
  banner: 'window.__ModuleLoader__.load({id:"dependency-graph-visualization",factory:require=>{',
  footer: "return DepgraphClientEntry;}});",
});
